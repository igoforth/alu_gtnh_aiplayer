// What is worn on the back, and the player's keyboard: feedback entry f22. The owner made a copter pack
// (adventurebackpack:copterPack of the Adventure Backpack mod)
// and wants it to fill it with diesel, put it on, switch it on and fly (rise, hover, fly forward, land) by itself
// like a real player.
// The entry points are the tools the work line's model uses (open_screen, click_slot, use_control, press_key,
// hold_keys, get_status) and the results it sees when tasks end;
// the game is a fake server that answers by method name the way the real body did on the test server (the numbers are
// from that run: 16 diesel cells fill 16000 mB,
// and in hover mode holding jump for 56 ticks rises from y 68 to 10.08 blocks above the ground). What a key does is
// that mod's business, and the brain only tells the visible changes as they are.

import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { BridgeApi } from '../src/bridge/api.ts'
import { BridgeClient } from '../src/bridge/client.ts'
import { BridgeError } from '../src/bridge/protocol.ts'
import type { BotStatus } from '../src/bridge/protocol.ts'
import { formatStatus, holdResultLines, moveResultLines, useLocalNames } from '../src/tools/format.ts'
import { makeAgent, modelCalls, taskEnded, told } from './agent-harness.ts'
import type { AgentHarness } from './agent-harness.ts'
import { tmpDir, waitFor } from './helpers.ts'
import { MockBridge } from './mock-bridge.ts'

const GT = 'gregtech:gt.metaitem.01'
const COPTER = 'adventurebackpack:copterPack'
const OPEN = 'keys.adventureBackpack.openInventory'
const ACTION = 'keys.adventureBackpack.toggleActions'
const KEYS = [
  { key: OPEN, name: 'Open Inventory', category: 'Adventure Backpack' },
  { key: ACTION, name: 'Toggle Actions', category: 'Adventure Backpack' },
]

/** Name table: display names of items and fluids as local packdata gives them. */
const NAMES: Record<string, string> = { [`${COPTER}/0`]: '直升机背包', [`${GT}/30708`]: '柴油单元', 'IC2:itemCellEmpty/0': '空单元' }

/**
 * How the body was on the test server at the time: a copter pack and 16 diesel cells in the inventory; not put on
 * yet.
 */
function body() {
  const state = {
    carried: [
      { slot: 1, id: COPTER, meta: 0, count: 1, name: 'Copter Pack' },
      { slot: 2, id: GT, meta: 30708, count: 16, name: 'Diesel Cell' },
    ] as { slot: number; id: string; meta: number; count: number; name: string }[],
    worn: false,
    fuel: 0,
    status: 0,
    screen: undefined as undefined | 'holding' | 'wearing',
    emptyCells: 0,
    busy: false,
    air: undefined as undefined | { aboveGround: number; motion: { x: number; y: number; z: number } },
  }
  const copterData = () => ({ wearableData: { fuelTank: state.fuel > 0 ? { Amount: state.fuel, FluidName: 'fuel' } : { Empty: '' }, inventory: [], status: state.status, tickCounter: 0 } })
  const tanks = () => [{ ...(state.fuel > 0 ? { fluid: 'fuel', name: 'Fuel', amount: state.fuel } : { amount: 0 }), capacity: 16000 }]
  // Its GUI: two fuel slots (which accept both the diesel cells carried and empty cells), plus the button that is
  // drawn only in the mod's client
  const screen = () =>
    state.screen === undefined
      ? { open: false }
      : {
          open: true,
          screen: 'ContainerCopter',
          slotCount: 38,
          slots: [
            ...state.carried.map((i) => ({ slot: i.slot, own: true, item: { id: i.id, meta: i.meta, count: i.count, name: i.name } })),
            { slot: 36, takes: [{ id: GT, meta: 30708, name: 'Diesel Cell' }] },
            state.emptyCells > 0 ? { slot: 37, item: { id: 'IC2:itemCellEmpty', meta: 0, count: state.emptyCells, name: 'Empty Cell' } } : { slot: 37, takes: [{ id: GT, meta: 30708, name: 'Diesel Cell' }] },
          ],
          controls: [state.screen === 'holding' ? { key: 'equip', kind: 'button', label: 'Shoulder Copter Pack' } : { key: 'unequip', kind: 'button', label: 'Unshoulder Copter Pack' }],
        }
  const status = () => ({
    name: 'Alu',
    online: true,
    dim: 0,
    pos: { x: 100.5, y: state.air ? 104.04 : 94, z: -69.5 },
    block: { x: 100, y: state.air ? 104 : 94, z: -70 },
    onGround: state.air === undefined,
    ...(state.air ? state.air : { aboveGround: 0, motion: { x: 0, y: -0.08, z: 0 } }),
    health: 20,
    maxHealth: 20,
    food: 20,
    inventory: state.carried,
    freeSlots: 36 - state.carried.length,
    ...(state.worn ? { worn: [{ slot: 'back', id: COPTER, meta: 0, count: 1, name: 'Copter Pack', tanks: tanks(), data: copterData() }] } : {}),
    task: null,
    queue: [],
  })
  return { state, screen, status }
}

function setup(t: { onTestFinished(fn: () => void | Promise<void>): void }): AgentHarness & { b: ReturnType<typeof body> } {
  const tmp = tmpDir()
  useLocalNames(
    { get: (id, meta) => (NAMES[`${id}/${meta ?? 0}`] ? { name: NAMES[`${id}/${meta ?? 0}`]! } : undefined), byEnglishName: () => undefined },
    { get: (fluid) => (fluid === 'fuel' ? { name: '柴油' } : undefined) },
  )
  const h = makeAgent({ dir: tmp.dir })
  t.onTestFinished(async () => {
    await h.agent.stop()
    useLocalNames(undefined)
    tmp.cleanup()
  })
  const b = body()
  const s = b.state
  const g = h.game.handlers
  g['bot.status'] = () => b.status()
  g['bot.keys'] = () => ({ keys: KEYS })
  g['screen.open'] = (p) => {
    if ((p.item as { id?: string } | undefined)?.id !== COPTER) throw new BridgeError('no_material', 'the bot carries no such item')
    s.screen = 'holding'
    return b.screen()
  }
  g['screen.look'] = () => b.screen()
  g['screen.click'] = (p) => {
    // Shift-clicking the diesel cells carried: the whole stack goes into the fuel slot and is poured into the tank
    // one by one, with the empty cells in the slot below; Shift-clicking that one: the empty cells go back into the
    // inventory
    if (p.slot === 2 && p.shift === true) {
      s.carried = s.carried.filter((i) => i.slot !== 2)
      s.fuel = 16000
      s.emptyCells = 16
    } else if (p.slot === 37 && p.shift === true) {
      s.carried.push({ slot: 2, id: 'IC2:itemCellEmpty', meta: 0, count: s.emptyCells, name: 'Empty Cell' })
      s.emptyCells = 0
    }
    return b.screen()
  }
  g['screen.press'] = (p) => {
    // Like the real body: the button does what it does in the mod's client, and then the GUI closes
    if (p.key === 'equip' && s.screen === 'holding') {
      s.carried = s.carried.filter((i) => i.id !== COPTER)
      s.worn = true
    } else if (p.key === 'unequip' && s.screen === 'wearing') {
      s.worn = false
      s.carried.push({ slot: 1, id: COPTER, meta: 0, count: 1, name: 'Copter Pack' })
    } else throw new BridgeError('bad_request', `the screen has no control "${String(p.key)}"; screen.look lists them`)
    s.screen = undefined
    return b.screen()
  }
  g['bot.key'] = (p) => {
    if (s.busy) throw new BridgeError('busy', 'a task is running; keys are pressed when the bot is idle')
    if (p.key !== OPEN && p.key !== ACTION) throw new BridgeError('bad_request', `no such key: ${String(p.key)}; the keys are ${JSON.stringify(KEYS)}`)
    if (p.key === OPEN) {
      if (s.worn) s.screen = 'wearing'
      return s.worn ? { key: OPEN, screen: b.screen() } : { key: OPEN }
    }
    if (!s.worn) return { key: ACTION }
    const was = s.status
    s.status = p.sneak === true ? (was === 0 ? 1 : 0) : was === 0 ? 0 : was === 1 ? 2 : 1
    if (s.status === was) return { key: ACTION }
    return { key: ACTION, changed: [{ slot: 'back', key: 'wearableData.status', was: String(was), now: String(s.status) }], said: [`CopterPack: ${['Off', 'Normal Mode', 'Hover Mode'][s.status]}.`] }
  }
  return Object.assign(h, { b })
}

/**
 * The part of that run in which it rose by holding jump (in hover mode, hold_keys { seconds: 15, jump: true, above:
 * 10 }): the result the body gave when the hold task ended.
 */
const RISE = {
  held: 56,
  stopped: 'above',
  from: { x: 63.51, y: 68, z: -9.29 },
  pos: { x: 63.51, y: 78.08, z: -9.29 },
  block: { x: 63, y: 78, z: -10 },
  onGround: false,
  aboveGround: 10.08,
  motion: { x: 0, y: 0.18, z: 0 },
  lowest: 68,
  highest: 78.08,
  track: [
    { x: 63.51, y: 68, z: -9.29, t: 0, above: 0 },
    { x: 63.51, y: 69.8, z: -9.29, t: 10, above: 1.8 },
    { x: 63.51, y: 71.6, z: -9.29, t: 20, above: 3.6 },
    { x: 63.51, y: 78.08, z: -9.29, t: 56, above: 10.08 },
  ],
  tanks: [{ fluid: 'fuel', name: 'Fuel', amount: 15969, capacity: 16000, slot: 'back', was: 15999 }],
}

describe("what is worn on the body, and the player's keyboard (copter pack, feedback entry f22)", () => {
  it('Opening the copter pack\'s screen from the hand: the two fuel slots say they take the diesel cells carried (not "nothing can be put in"), and the buttons come with their in-game descriptions; Shift-clicking a diesel cell puts it in, the empty cells are taken back, and after pressing equip it says what is worn on the back and how much is in the tank', async (t) => {
    const h = setup(t)
    const opened = await modelCalls(h, 'open_screen', { item: { id: COPTER } })
    assert.equal(opened.isError, false, opened.content)
    assert.match(opened.content, /- slots 36–37 \(takes only some things; of what you carry: 柴油单元 \[gregtech:gt\.metaitem\.01\/30708\]\): empty \(2\)/)
    assert.doesNotMatch(opened.content, /OUTPUT/)
    assert.match(opened.content, /- equip \[button\]: "Shoulder Copter Pack"/)

    const poured = await modelCalls(h, 'click_slot', { slot: 2, shift: true })
    assert.match(poured.content, /- slot 37: 16× 空单元 \[IC2:itemCellEmpty\]/)
    await modelCalls(h, 'click_slot', { slot: 37, shift: true })

    const worn = await modelCalls(h, 'use_control', { key: 'equip' })
    assert.equal(worn.isError, false, worn.content)
    assert.deepEqual(worn.content.split('\n').slice(0, 2), [
      'Pressed; the screen closed with it. What you wear outside the armor slots now:',
      '- on your back: "直升机背包" [adventurebackpack:copterPack]; tank: 16000 of 16000 mB Fuel [fluid fuel]; its data: wearableData.fuelTank.Amount=16000, wearableData.fuelTank.FluidName="fuel", wearableData.inventory=[0 entries], wearableData.status=0, wearableData.tickCounter=0',
    ])
    assert.deepEqual(h.game.callsOf('screen.press'), [{ bot: 'Alu', key: 'equip' }])
  })

  it("press_key without a key lists the keys the body can press; pressing one: the body gets the key's name and sneak, and the result says which value of the worn item's data changed and what the game said; when a screen opened, what it looks like; when nothing changed, that is said truthfully", async (t) => {
    const h = setup(t)
    const list = await modelCalls(h, 'press_key', {})
    assert.equal(list.content, ['The keys mods add here that you can press (press_key with "key"):', `- ${OPEN} "Open Inventory" (Adventure Backpack)`, `- ${ACTION} "Toggle Actions" (Adventure Backpack)`].join('\n'))

    // Pressed without wearing it: nothing changed
    const idle = await modelCalls(h, 'press_key', { key: ACTION, sneak: true })
    assert.match(idle.content, /^Pressed keys\.adventureBackpack\.toggleActions while sneaking\.\nNothing visible changed: /)

    h.b.state.worn = true
    h.b.state.fuel = 16000
    const on = await modelCalls(h, 'press_key', { key: ACTION, sneak: true })
    assert.equal(on.content, ['Pressed keys.adventureBackpack.toggleActions while sneaking.', 'What you wear changed: back: wearableData.status 0 → 1', 'The game said: CopterPack: Normal Mode.'].join('\n'))
    const hover = await modelCalls(h, 'press_key', { key: ACTION })
    assert.match(hover.content, /wearableData\.status 1 → 2\nThe game said: CopterPack: Hover Mode\.$/)
    assert.deepEqual(h.game.callsOf('bot.key'), [
      { bot: 'Alu', key: ACTION, sneak: true },
      { bot: 'Alu', key: ACTION, sneak: true },
      { bot: 'Alu', key: ACTION },
    ])

    // The GUI of what is worn on the back: the button for taking it off is there
    const screen = await modelCalls(h, 'press_key', { key: OPEN })
    assert.match(screen.content, /^Pressed keys\.adventureBackpack\.openInventory\.\nScreen "ContainerCopter" is open/)
    assert.match(screen.content, /- unequip \[button\]: "Unshoulder Copter Pack"/)
  })

  it('press_key is refused by the body: a task is running, there is no such key, or the body is older than the keys; each says truthfully what to do', async (t) => {
    const h = setup(t)
    h.b.state.busy = true
    const busy = await modelCalls(h, 'press_key', { key: ACTION })
    assert.deepEqual([busy.isError, busy.content], [true, 'A task of yours is running: keys are pressed while you have no task. Wait for it to end (or cancel_task), then press it.'])
    h.b.state.busy = false
    const wrong = await modelCalls(h, 'press_key', { key: 'key.jump' })
    assert.equal(wrong.isError, true)
    assert.match(wrong.content, /^Not pressed: no such key: key\.jump; .*press_key without "key" lists the keys\.$/)
    delete h.game.handlers['bot.keys']
    const old = await modelCalls(h, 'press_key', {})
    assert.deepEqual([old.isError, old.content], [true, 'The body on the game server is older than mod keys: it has no keys to press.'])
  })

  it('hold_keys starts a hold task: seconds become ticks, only the keys held are included, and toward, range, y and above are passed on as given; queue means queueing', async (t) => {
    const h = setup(t)
    await modelCalls(h, 'hold_keys', { seconds: 10, jump: true, y: 104 })
    await modelCalls(h, 'hold_keys', { seconds: 2.5, toward: { x: 70, z: -70 }, range: 8, sneak: false, queue: true })
    await modelCalls(h, 'hold_keys', { seconds: 20, sneak: true, above: 0 })
    assert.deepEqual(h.game.callsOf('task.start'), [
      { bot: 'Alu', task: { type: 'hold', ticks: 200, jump: true, y: 104 }, mode: 'replace' },
      { bot: 'Alu', task: { type: 'hold', ticks: 50, toward: { x: 70, z: -70 }, range: 8 }, mode: 'append' },
      { bot: 'Alu', task: { type: 'hold', ticks: 400, sneak: true, above: 0 }, mode: 'replace' },
    ])
    const tooLong = await modelCalls(h, 'hold_keys', { seconds: 61, jump: true })
    // hold_keys is one it finds by searching, so the error comes with what the tool takes
    assert.equal(tooLong.isError, true)
    assert.match(tooLong.content, /^Invalid arguments for hold_keys: seconds must be <= 60\nhold_keys's input schema: \{"type":"object","properties":\{"seconds":/)
    // The moment of landing: let go when the height above ground is 0 (numbers from that run)
    const before = h.llm.requests.length
    h.llm.enqueue({ message: { role: 'assistant', content: [] }, stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1 }, model: 'scripted' })
    h.agent.handleEvent(taskEnded('t9', 'done', { type: 'hold', params: { type: 'hold', ticks: 400, sneak: true, above: 0 }, result: { ...RISE, held: 34, stopped: 'above', pos: { x: 33.48, y: 68, z: -9.3 }, onGround: true, aboveGround: 0, motion: { x: -0.01, y: -0.18, z: 0 } } }))
    await waitFor('the work line was woken', () => h.llm.requests.length > before)
    const seen = JSON.stringify(h.llm.requests[before]!.messages.at(-1))
    assert.ok(seen.includes('held sneak for 1.7 s (34 ticks), let go because your height above the ground reached the one given'), seen)
    assert.ok(seen.includes('now at (33.48, 68, -9.3): on the ground, moving down 0.18 and 0.01 sideways (x -0.01, z 0) blocks per tick'), seen)
  })

  it('hold_keys with fly taps jump twice: it is passed to the hold task, and the result says what became of the flight, or that an older body knows none', async (t) => {
    const h = setup(t)
    await modelCalls(h, 'hold_keys', { seconds: 3, fly: true, jump: true, above: 10 })
    await modelCalls(h, 'hold_keys', { seconds: 1, fly: false })
    assert.deepEqual(h.game.callsOf('task.start'), [
      { bot: 'Alu', task: { type: 'hold', ticks: 60, jump: true, fly: true, above: 10 }, mode: 'replace' },
      { bot: 'Alu', task: { type: 'hold', ticks: 20, fly: false }, mode: 'replace' },
    ])
    const last = (result: Record<string, unknown>, fly?: boolean): string | undefined => holdResultLines({ ...RISE, ...result }, { fly })[2]
    assert.equal(last({ canFly: true, flying: true }, true), 'flying: jump climbs, sneak sinks, with neither you stay at this height')
    assert.equal(last({ canFly: false, flying: false }, true), 'not flying: the two taps of jump did nothing, because nothing you wear or carry lets you fly that way now')
    assert.equal(last({ canFly: true, flying: false }, true), 'not flying now, though you may fly: a flight ends when you touch the ground')
    assert.equal(last({ canFly: true, flying: false }, false), 'not flying')
    assert.equal(last({ canFly: true, flying: true }), 'flying')
    assert.equal(last({}, true), 'jump was not tapped twice: the body on the game server is older than that flight')
    assert.ok(last({})!.startsWith('started at'))
    assert.ok(formatStatus({ name: 'Alu', online: true, canFly: true } as BotStatus).includes('able to fly (hold_keys with fly: true starts it)'))
    assert.ok(formatStatus({ name: 'Alu', online: true, canFly: true, flying: true, onGround: false, aboveGround: 4 } as BotStatus).includes('flying (hold_keys: jump climbs, sneak sinks, fly: false ends it)'))
  })

  it('hold_keys passes sprint and jumpAtEdge to the hold task and the result names them; go_to passes fly: false, which keeps a bot that may fly on foot, and nothing when it is not given', async (t) => {
    const h = setup(t)
    await modelCalls(h, 'hold_keys', { seconds: 2, toward: { x: 70, z: -70 }, sprint: true, jumpAtEdge: true })
    await modelCalls(h, 'go_to', { x: 5, z: 6, fly: false })
    await modelCalls(h, 'go_to', { x: 5, z: 6 })
    assert.deepEqual(h.game.callsOf('task.start').map((c) => (c as { task: Record<string, unknown> }).task), [
      { type: 'hold', ticks: 40, sprint: true, jumpAtEdge: true, toward: { x: 70, z: -70 } },
      { type: 'goto', x: 5, z: 6, dig: false, climb: false, maxDrop: 3, fly: false },
      { type: 'goto', x: 5, z: 6, dig: false, climb: false, maxDrop: 3 },
    ])
    assert.equal(holdResultLines(RISE, { sprint: true, jumpAtEdge: true, toward: { x: 70, z: -70 } })[0], 'held sprint + jump where the floor ends + forward toward (70, -70) for 2.8 s (56 ticks), let go because your height above the ground reached the one given')
  })

  it('A go_to that arrives within range but not on the block it was sent to says how far short and of what, from the body\'s figures or, for a body that gives none, from what was asked; on the block itself it says nothing more', () => {
    const at = { block: { x: 336, y: 4, z: 849 } }
    assert.deepEqual(moveResultLines({ ...at, target: { x: 338, z: 849 }, range: 2, distance: 2 }), ['at (336,4,849), 2 blocks short of (338, 849), within the range asked for (2)'])
    assert.deepEqual(moveResultLines(at, { type: 'goto', x: 338, z: 849, range: 2 }), ['at (336,4,849), 2 blocks short of (338, 849), within the range asked for (2)'])
    assert.deepEqual(moveResultLines({ block: { x: 337, y: 4, z: 848 } }, { type: 'goto', x: 338, z: 849, range: 1 }), ['at (337,4,848), 1.4 blocks short of (338, 849)'])
    assert.deepEqual(moveResultLines({ block: { x: 338, y: 9, z: 849 }, dy: 5, target: { x: 338, y: 4, z: 849 }, range: 1, distance: 0 }), ['at (338,9,849), feet 5 above the height asked for'])
    // Walking to a player has no block it was sent to
    assert.deepEqual(moveResultLines(at), ['at (336,4,849)'])
  })

  it('The end of a hold task: when woken the work line sees what was pressed, for how long and why it was let go, where it is now, how high above the ground and how it is moving, some points on the way, and how much of the worn tank was used; get_status in the air gives the height above the ground and what is worn', async (t) => {
    const h = setup(t)
    h.llm.enqueue({ message: { role: 'assistant', content: [] }, stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1 }, model: 'scripted' })
    h.agent.handleEvent(taskEnded('t9', 'done', { type: 'hold', params: { type: 'hold', ticks: 300, jump: true, above: 10 }, result: RISE }))
    await waitFor('the work line was woken', () => h.llm.requests.length > 0)
    const seen = JSON.stringify(h.llm.requests[0]!.messages.at(-1))
    for (const line of [
      'held jump for 2.8 s (56 ticks), let go because your height above the ground reached the one given',
      'now at (63.51, 78.08, -9.29): in the air, 10.08 blocks above the ground, moving up 0.18 blocks per tick',
      'started at (63.51, 68, -9.29); lowest y 68, highest y 78.08',
      'on the way: 0s (63.51, 68, -9.29) 0 up; 0.5s (63.51, 69.8, -9.29) 1.8 up; 1s (63.51, 71.6, -9.29) 3.6 up; 2.8s (63.51, 78.08, -9.29) 10.08 up',
      'tanks of what you wear: 15969 of 16000 mB Fuel [fluid fuel] (was 15999)',
    ]) assert.ok(seen.includes(line), `missing: ${line}\nin: ${seen}`)
    await h.agent.whenIdle()

    h.b.state.worn = true
    h.b.state.fuel = 15969
    h.b.state.status = 2
    h.b.state.air = { aboveGround: 10.04, motion: { x: 0, y: 0, z: 0 } }
    const status = await modelCalls(h, 'get_status')
    assert.match(status.content, /at block \(100,104,-70\), health 20\/20, food 20, in the air, 10\.04 blocks above the ground, not moving\n/)
    assert.match(status.content, /\nWorn on your back: "直升机背包" \[adventurebackpack:copterPack\]; tank: 15969 of 16000 mB Fuel \[fluid fuel\]; its data: .*wearableData\.status=2/)
  })

  it('One turn of the work line following the manual: open, fill, put on, start, switch to hover, hold jump; what reaches the body at each step is exactly what a player would do', async (t) => {
    const h = setup(t)
    const steps: [string, unknown][] = [
      ['open_screen', { item: { id: COPTER } }],
      ['click_slot', { slot: 2, shift: true }],
      ['click_slot', { slot: 37, shift: true }],
      ['use_control', { key: 'equip' }],
      ['press_key', { key: ACTION, sneak: true }],
      ['press_key', { key: ACTION }],
      ['hold_keys', { seconds: 15, jump: true, above: 10 }],
    ]
    h.llm.enqueue(...steps.map(([name, input], n) => ({ message: { role: 'assistant' as const, content: [{ type: 'tool_call' as const, id: `s${n}`, name, input }] }, stopReason: 'tool_use' as const, usage: { inputTokens: 1, outputTokens: 1 }, model: 'scripted' })), { message: { role: 'assistant', content: [] }, stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1 }, model: 'scripted' })
    h.agent.handleEvent(told('Fill the copter pack with diesel, put it on, and fly ten blocks off the ground'))
    await h.agent.whenIdle()
    const acts = h.game.calls.filter((c) => ['screen.open', 'screen.click', 'screen.press', 'bot.key', 'task.start'].includes(c.method)).map((c) => [c.method, c.params])
    assert.deepEqual(acts, [
      ['screen.open', { bot: 'Alu', item: { id: COPTER } }],
      ['screen.click', { bot: 'Alu', slot: 2, shift: true }],
      ['screen.click', { bot: 'Alu', slot: 37, shift: true }],
      ['screen.press', { bot: 'Alu', key: 'equip' }],
      ['bot.key', { bot: 'Alu', key: ACTION, sneak: true }],
      ['bot.key', { bot: 'Alu', key: ACTION }],
      ['task.start', { bot: 'Alu', task: { type: 'hold', ticks: 300, jump: true, above: 10 }, mode: 'replace' }],
    ])
    assert.deepEqual([h.b.state.worn, h.b.state.fuel, h.b.state.status], [true, 16000, 2])
  })

  it("The mock body (npm run mock-bridge, used for panel development) answers by the protocol: listing keys, pressing keys (busy while a task runs, bad_request for a key that doesn't exist), the switch of the copter pack on the back, worn and the height above the ground in the status, and hold tasks", async (t) => {
    const bridge = new MockBridge({ bots: ['Alu'] })
    await bridge.start()
    const client = new BridgeClient({ address: () => ({ host: '127.0.0.1', port: bridge.port }), token: () => bridge.token, clientName: 'brain/test', requestTimeoutMs: 2000, reconnectMinMs: 20, reconnectMaxMs: 100, resume: { load: () => undefined, save: () => {} } })
    client.start()
    t.onTestFinished(async () => {
      client.stop()
      await bridge.stop()
    })
    await waitFor('connected', () => client.isConnected())
    const api = new BridgeApi(client)
    assert.deepEqual((await api.botKeys()).keys, KEYS)
    assert.deepEqual(await api.botKey('Alu', ACTION, true), { key: ACTION })
    bridge.bots.get('Alu')!.worn = [{ slot: 'back', id: COPTER, meta: 0, count: 1, name: 'Copter Pack', tanks: [{ fluid: 'fuel', name: 'Fuel', amount: 16000, capacity: 16000 }], data: { wearableData: { status: 0 } } }]
    assert.deepEqual(await api.botKey('Alu', ACTION, true), { key: ACTION, changed: [{ slot: 'back', key: 'wearableData.status', was: '0', now: '1' }], said: ['CopterPack: Normal Mode.'] })
    const status = await api.botStatus('Alu')
    assert.deepEqual([status.worn?.[0]?.data, status.aboveGround, status.motion], [{ wearableData: { status: 1 } }, 0, { x: 0, y: -0.08, z: 0 }])
    await assert.rejects(api.botKey('Alu', 'key.jump'), (e: unknown) => e instanceof BridgeError && e.code === 'bad_request')
    await assert.rejects(api.taskStart('Alu', { type: 'hold', ticks: 0 }), (e: unknown) => e instanceof BridgeError && e.code === 'bad_request')
    const started = await api.taskStart('Alu', { type: 'hold', ticks: 40, jump: true })
    await assert.rejects(api.botKey('Alu', ACTION), (e: unknown) => e instanceof BridgeError && e.code === 'busy')
    const ended = bridge.completeTask('Alu')
    assert.deepEqual([ended.id, ended.state, (ended.result as { held?: number }).held], [started.task.id, 'done', 40])
  })
})

// The Cosmetic Armor screen (Cosmetic Armor Reworked): its key opens it like any screen, the four cosmetic slots are
// slots, and the toggle buttons only its client draws come as switches with the state the mod has for them.
describe('the Cosmetic Armor screen: hiding worn armor', () => {
  const COS = 'cos.key.openCosArmorInventory'
  const PLACES = ['head', 'chest', 'legs', 'feet']

  function cosmetic(t: { onTestFinished(fn: () => void | Promise<void>): void }) {
    const tmp = tmpDir()
    const h = makeAgent({ dir: tmp.dir })
    t.onTestFinished(async () => {
      await h.agent.stop()
      tmp.cleanup()
    })
    const state = { open: false, hidden: { head: false, chest: false, legs: false, feet: false } as Record<string, boolean> }
    const screen = () =>
      state.open
        ? {
            open: true,
            screen: 'ContainerCosArmor',
            slotCount: 49,
            slots: [
              { slot: 5, own: true, item: { id: 'minecraft:iron_helmet', meta: 0, count: 1, name: 'Iron Helmet' } },
              ...[9, 10, 11, 12].map((slot, n) => ({ slot, x: 80, y: 8 + 18 * n, takes: [] })),
            ],
            controls: PLACES.map((place) => ({ key: `hideArmor:${place}`, kind: 'switch', value: state.hidden[place] })),
          }
        : { open: false }
    const place = (key: unknown): string => {
      const at = String(key).replace(/^hideArmor:/, '')
      if (!state.open || !PLACES.includes(at) || String(key) !== `hideArmor:${at}`) throw new BridgeError('bad_request', `the screen has no control "${String(key)}"; screen.look lists them`)
      return at
    }
    const g = h.game.handlers
    g['bot.keys'] = () => ({ keys: [{ key: COS, name: 'Open Cosmetic Armor Inventory', category: 'Inventory' }] })
    g['bot.key'] = (p) => {
      // Like the real body: the key opens the screen, and pressed on that screen closes it
      state.open = !state.open
      return { key: p.key, screen: screen() }
    }
    g['screen.look'] = () => screen()
    g['screen.press'] = (p) => {
      const at = place(p.key)
      state.hidden[at] = !state.hidden[at]
      return screen()
    }
    g['screen.set'] = (p) => {
      state.hidden[place(p.key)] = p.value === true
      return screen()
    }
    return Object.assign(h, { state })
  }

  it('press_key lists its key and opens the screen: the four toggles are switches that say off; use_control flips one and the screen shows it on; with a value it is set; a name the screen does not have is refused in the body\'s words', async (t) => {
    const h = cosmetic(t)
    assert.match((await modelCalls(h, 'press_key', {})).content, /- cos\.key\.openCosArmorInventory "Open Cosmetic Armor Inventory" \(Inventory\)/)
    const opened = await modelCalls(h, 'press_key', { key: COS })
    assert.match(opened.content, /^Pressed cos\.key\.openCosArmorInventory\.\nScreen "ContainerCosArmor" is open/)
    assert.match(opened.content, /Its controls besides slots \(4; the names are the screen's own, use_control works them\):\n- hideArmor:head \[switch\]: off\n- hideArmor:chest \[switch\]: off\n- hideArmor:legs \[switch\]: off\n- hideArmor:feet \[switch\]: off/)

    const hid = await modelCalls(h, 'use_control', { key: 'hideArmor:head' })
    assert.equal(hid.isError, false, hid.content)
    assert.match(hid.content, /- hideArmor:head \[switch\]: on\n- hideArmor:chest \[switch\]: off/)
    const set = await modelCalls(h, 'use_control', { key: 'hideArmor:feet', value: 'true' })
    assert.match(set.content, /- hideArmor:head \[switch\]: on\n- hideArmor:chest \[switch\]: off\n- hideArmor:legs \[switch\]: off\n- hideArmor:feet \[switch\]: on/)
    const back = await modelCalls(h, 'use_control', { key: 'hideArmor:head', value: 'false' })
    assert.match(back.content, /- hideArmor:head \[switch\]: off/)
    assert.deepEqual(h.game.callsOf('screen.press'), [{ bot: 'Alu', key: 'hideArmor:head' }])
    assert.deepEqual(h.game.callsOf('screen.set'), [
      { bot: 'Alu', key: 'hideArmor:feet', value: true },
      { bot: 'Alu', key: 'hideArmor:head', value: false },
    ])

    const wrong = await modelCalls(h, 'use_control', { key: 'hideArmor:hat' })
    assert.equal(wrong.isError, true)
    assert.match(wrong.content, /^Not done: the screen has no control "hideArmor:hat"/)
    assert.deepEqual(h.state.hidden, { head: false, chest: false, legs: false, feet: true })
  })
})
