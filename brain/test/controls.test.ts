// Things in a GUI other than slots (switches, options, tabs, fluid slots, buttons), and processing whose "product is
// a fluid".
// The owner's case: steel plates were melted into molten steel in a fluid extractor, and the fluid stayed in its
// tank; the solidifier was empty because the extractor's "fluid auto output" was off.
// It has to be able to open the machine's GUI, see this switch and turn it on.
// The entry points are the tools the work line's model uses and the routines it writes; the game is a fake server
// that answers by method name. Controls are named as in the real GUIs (the GUI's own names, which neither body nor
// brain explains).

import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it as base } from 'vitest'
import { BridgeError } from '../src/bridge/protocol.ts'
import { DesignWorkspace } from '../src/design/index.ts'
import { useLocalNames } from '../src/tools/format.ts'
import { runTool } from '../src/tools/index.ts'
import type { Tool } from '../src/tools/index.ts'
import { obj } from '../src/tools/schema.ts'
import { lineCalls, makeAgent, modelCalls, reply, taskEnded, told } from './agent-harness.ts'
import type { AgentHarness } from './agent-harness.ts'
import { openPackData, tmpDir, waitFor } from './helpers.ts'
import { fails, hears, ok, toolContext, without, writePackdata } from './tool-harness.ts'

const it = base.extend('h', () => setup())

const GT = 'gregtech:gt.metaitem.01'
const EXTRACTOR = { x: -527, y: 70, z: 41 }
const PANEL = 'basicmachine.fluidextractor.tier.02'
const PLATE = { id: GT, meta: 17305, count: 2, name: 'Steel Plate' }
const MOLD = { id: GT, meta: 32322, count: 1, name: 'Mold (Ring)' }

/**
 * The fluid extractor's GUI: one input slot, one output slot, plus its own controls. state is what changes in the
 * tests.
 */
function screen(state: { autoOutput: boolean; coverOpen: boolean; mode: string; limit: number; label: string }) {
  return {
    open: true,
    screen: 'Basic Fluid Extractor',
    slotCount: (state.coverOpen ? 11 : 2) + 36,
    slots: [
      { slot: 0, item: PLATE },
      { slot: 1, takesNothing: true },
      // With the cover's tab open, its 9 slots follow the machine's own
      ...(state.coverOpen ? [{ slot: 2, item: MOLD }, ...Array.from({ length: 8 }, (_, n) => ({ slot: 3 + n }))] : []),
    ],
    controls: [
      { panel: PANEL, key: 'fluidAutoOutput:0', kind: 'switch', value: state.autoOutput },
      { panel: PANEL, key: 'itemAutoOutput:0', kind: 'switch', value: false },
      { panel: PANEL, key: 'powerfail:0', kind: 'switch', value: false, readOnly: true },
      { panel: PANEL, key: 'cover_panel_west', kind: 'panel', open: state.coverOpen },
      { panel: PANEL, key: 'auto_sync:tank:3', kind: 'fluid', fluid: 'molten.steel', name: 'Molten Steel', amount: 288, capacity: 32000, fills: false, drains: true },
      { panel: PANEL, key: 'auto_sync:tank:4', kind: 'fluid', amount: 0, capacity: 16000, fills: true, drains: true },
      { panel: PANEL, key: 'outputMode:0', kind: 'choice', value: state.mode, options: ['NONE', 'ITEMS', 'FLUIDS'] },
      { panel: PANEL, key: 'limit:0', kind: 'number', value: state.limit },
      { panel: PANEL, key: 'label:0', kind: 'text', value: state.label },
      { panel: PANEL, key: 'progress:0', kind: 'value', value: '0/24', type: 'ProgressSH' },
      // A switch of the same name on another panel
      { panel: 'sideSelection_fluid', key: 'fluidAutoOutput:0', kind: 'switch', value: true },
      { panel: 'sideSelection_fluid', key: 'reset', kind: 'button' },
    ],
  }
}

function setup(): AgentHarness & { state: Parameters<typeof screen>[0] } {
  const tmp = tmpDir()
  // A small set of local packdata: only so that the fluid has a Chinese name (熔融钢, molten steel)
  const dir = writePackdata(path.join(tmp.dir, 'packdata'), {
    items: [{ id: GT, meta: 17305, name: '钢板', en: 'Steel Plate' }, { id: GT, meta: 32322, name: '模具（环）', en: 'Mold (Ring)' }],
    handlers: [{ key: 'gt.recipe.fluidextractor', name: '流体提取机', mod: 'GregTech', machines: [], read: 'gregtech' }],
    recipes: [{ h: 'gt.recipe.fluidextractor', in: [{ id: GT, meta: 17305, n: 1 }], out: [], fout: [{ f: 'molten.steel', name: '熔融钢', mb: 144 }], eut: 30, ticks: 24 }],
  })
  const packdata = openPackData(dir)
  useLocalNames(packdata.items, packdata.fluids)
  const h = makeAgent({ dir: tmp.dir, design: new DesignWorkspace({ dataDir: tmp.dir, packdata }), packdata })
  const state = { autoOutput: false, coverOpen: false, mode: 'NONE', limit: 0, label: '' }
  const g = h.game.handlers
  g['screen.open'] = () => screen(state)
  g['screen.look'] = () => screen(state)
  // Like the real body: finds controls by name (in full, or only the part before the colon; ambiguous names need the
  // panel) and gives the GUI's new look afterwards
  const find = (p: Record<string, unknown>) => {
    const found = screen(state).controls.filter((c) => (p.panel === undefined || c.panel === p.panel) && (c.key === p.key || c.key.slice(0, c.key.lastIndexOf(':')) === p.key))
    if (found.length === 0) throw new BridgeError('bad_request', `the screen has no control "${String(p.key)}"; screen.look lists them`)
    if (found.length > 1) throw new BridgeError('bad_request', `more than one control is called "${String(p.key)}": give its full key and its panel`)
    return found[0]!
  }
  g['screen.press'] = (p) => {
    const c = find(p)
    if (c.readOnly) throw new BridgeError('denied', `the screen only shows "${String(p.key)}"; it does not take a change of it from a player`)
    if (c.key === 'fluidAutoOutput:0' && c.panel === PANEL) state.autoOutput = !state.autoOutput
    else if (c.key === 'cover_panel_west') state.coverOpen = !state.coverOpen
    else if (c.kind === 'choice' || c.kind === 'number' || c.kind === 'text' || c.kind === 'value') throw new BridgeError('bad_request', `"${String(p.key)}" is not something a click works; set its value instead`)
    return screen(state)
  }
  g['screen.set'] = (p) => {
    const c = find(p)
    if (c.readOnly) throw new BridgeError('denied', `the screen only shows "${String(p.key)}"; it does not take a change of it from a player`)
    if (c.key === 'outputMode:0') {
      if (!['NONE', 'ITEMS', 'FLUIDS'].includes(String(p.value))) throw new BridgeError('bad_request', '"outputMode" is one of: [NONE, ITEMS, FLUIDS]')
      state.mode = String(p.value)
    } else if (c.key === 'limit:0') state.limit = Number(p.value)
    else if (c.key === 'label:0') state.label = String(p.value)
    else if (c.key === 'fluidAutoOutput:0') state.autoOutput = p.value === true
    else throw new BridgeError('bad_request', `"${String(p.key)}" is not a value that can be set; press it, or look at what kind it is`)
    return screen(state)
  }
  return Object.assign(h, { state })
}

/** The work line starts this program as a routine: what it returned. */
async function routine(h: AgentHarness, code: string): Promise<unknown> {
  h.llm.enqueue(reply('', [{ name: 'start_routine', input: { code } }]), reply(''))
  h.agent.handleEvent(told('Work the machine'))
  await waitFor('the routine finished', () => h.agent.status().routine?.status === 'done')
  return JSON.parse(h.agent.status().routine!.value!)
}

/** The lines the model sees when it opens a screen, which is this one when it is given. */
async function opens(h: AgentHarness, view?: Record<string, unknown>, at: object = EXTRACTOR): Promise<string[]> {
  if (view) h.game.handlers['screen.open'] = () => view
  return (await ok(modelCalls(h, 'open_screen', { at }))).split('\n')
}

const CONTROLS_HEAD = "Its controls besides slots (12; use_control works them by name):"

describe('controls on a screen besides the slots', () => {
  it("Opening a machine's screen: switches, display-only ones, tabs, fluid slots, choices, numbers, texts and buttons are all listed as they are: the names the screen itself gives them, with their kind and current value, and fluids by their display name in the game; the data a program gets has all of them", async ({ h }) => {
    const opened = await modelCalls(h, 'open_screen', { at: EXTRACTOR })
    assert.deepEqual(opened.content.split('\n'), [
      'Screen "Basic Fluid Extractor" is open (38 slots in all).',
      'Its slots (2):',
      '- slot 0: 2× Steel Plate [gregtech:gt.metaitem.01/17305]',
      '- slot 1 (OUTPUT: products appear here, nothing can be put in): empty',
      CONTROLS_HEAD,
      'on panel "basicmachine.fluidextractor.tier.02":',
      '- fluidAutoOutput:0 [switch]: off',
      '- itemAutoOutput:0 [switch]: off',
      '- powerfail:0 [switch, display only]: off',
      '- cover_panel_west [panel]: closed',
      '- auto_sync:tank:3 [fluid slot]: 288 of 32000 mB Molten Steel [fluid molten.steel]; gives to a fluid container on your cursor',
      '- auto_sync:tank:4 [fluid slot]: empty (holds up to 16000 mB); gives to and takes from a fluid container on your cursor',
      '- outputMode:0 [choice]: "NONE" of NONE, ITEMS, FLUIDS',
      '- limit:0 [number]: 0',
      '- label:0 [text]: ""',
      '- progress:0 [shown value, ProgressSH]: "0/24"',
      'on panel "sideSelection_fluid":',
      '- fluidAutoOutput:0 [switch]: on',
      '- reset [button]',
      'Your own inventory is empty.',
      'Nothing on your cursor.',
    ])
    // A routine (a program that acts) gets the same, without a control missing
    const value = await routine(h, `const r = await tool('open_screen', { at: ${JSON.stringify(EXTRACTOR)} }); return r.data.controls.map((c) => [c.key, c.kind, c.value ?? c.open ?? c.amount ?? null])`)
    assert.deepEqual(value, [
      ['fluidAutoOutput:0', 'switch', false], ['itemAutoOutput:0', 'switch', false], ['powerfail:0', 'switch', false], ['cover_panel_west', 'panel', false],
      ['auto_sync:tank:3', 'fluid', 288], ['auto_sync:tank:4', 'fluid', 0], ['outputMode:0', 'choice', 'NONE'], ['limit:0', 'number', 0], ['label:0', 'text', ''], ['progress:0', 'value', '0/24'],
      ['fluidAutoOutput:0', 'switch', true], ['reset', 'button', null],
    ])
  })

  it('Press: switching "fluid auto output" on and opening a cover\'s tab: the body gets which control was pressed, and what comes back is the screen as it is now (the switch becomes on; the tab is open and the cover\'s slots appear among the slots); right click and holding Shift get through too', async ({ h }) => {
    await modelCalls(h, 'open_screen', { at: EXTRACTOR })
    // Switches of the same name: another panel also has a fluidAutoOutput, so it has to be said which panel's
    const pressed = (await modelCalls(h, 'use_control', { key: 'fluidAutoOutput', panel: PANEL })).content.split('\n')
    assert.equal(pressed[6], '- fluidAutoOutput:0 [switch]: on')
    const tab = (await modelCalls(h, 'use_control', { key: 'cover_panel_west' })).content.split('\n')
    assert.deepEqual(tab.slice(0, 7), [
      'Screen "Basic Fluid Extractor" is open (47 slots in all).',
      'Its slots (11):',
      '- slot 0: 2× Steel Plate [gregtech:gt.metaitem.01/17305]',
      '- slot 1 (OUTPUT: products appear here, nothing can be put in): empty',
      '- slot 2: 1× Mold (Ring) [gregtech:gt.metaitem.01/32322]',
      '- slots 3–10: empty (8)',
      CONTROLS_HEAD,
    ])
    assert.ok(tab.includes('- cover_panel_west [panel]: open (its slots are among the slots above)'))
    // Fluid slot: clicked with a container on the cursor; right button and Shift are passed to the body unchanged
    await modelCalls(h, 'use_control', { key: 'auto_sync:tank:3', right: true, shift: true })
    await modelCalls(h, 'use_control', { key: 'reset' })
    assert.deepEqual(h.game.callsOf('screen.press'), [
      { bot: 'Alu', key: 'fluidAutoOutput', panel: PANEL },
      { bot: 'Alu', key: 'cover_panel_west' },
      { bot: 'Alu', key: 'auto_sync:tank:3', button: 1, shift: true },
      { bot: 'Alu', key: 'reset' },
    ])
    assert.equal(h.game.callsOf('screen.set').length, 0)
  })

  it('Set: choosing an option, a number, a text, and a switch as true or false: the body gets the value in its own type (true/false as true/false, numbers as numbers); the screen that comes back has the new value', async ({ h }) => {
    await modelCalls(h, 'open_screen', { at: EXTRACTOR })
    await ok(modelCalls(h, 'use_control', { key: 'outputMode', value: 'FLUIDS' }), /\n- outputMode:0 \[choice\]: "FLUIDS" of NONE, ITEMS, FLUIDS\n/)
    await modelCalls(h, 'use_control', { key: 'limit', value: 64 })
    await modelCalls(h, 'use_control', { key: 'label', value: '钢水' })
    const sw = (await modelCalls(h, 'use_control', { key: 'fluidAutoOutput:0', panel: PANEL, value: true })).content
    assert.match(sw, /\n- fluidAutoOutput:0 \[switch\]: on\n/)
    assert.match(sw, /\n- limit:0 \[number\]: 64\n- label:0 \[text\]: "钢水"\n/)
    assert.deepEqual(h.game.callsOf('screen.set'), [
      { bot: 'Alu', key: 'outputMode', value: 'FLUIDS' },
      { bot: 'Alu', key: 'limit', value: 64 },
      { bot: 'Alu', key: 'label', value: '钢水' },
      { bot: 'Alu', key: 'fluidAutoOutput:0', panel: PANEL, value: true },
    ])
    assert.equal(h.game.callsOf('screen.press').length, 0)
  })

  it("What can't be pressed or set is said truthfully: display-only controls take no change; no control of that name, several of that name, or something that isn't one of its options, in the screen's own words, with how to list the controls again; nothing was changed", async ({ h }) => {
    await modelCalls(h, 'open_screen', { at: EXTRACTOR })
    const cases: [Record<string, unknown>, string][] = [
      [{ key: 'powerfail' }, 'Not changed: the screen only shows "powerfail"; it does not take a change of it from a player. A control marked "display only" shows a state and takes no change.'],
      [{ key: 'powerfail', value: true }, 'Not changed: the screen only shows "powerfail"; it does not take a change of it from a player. A control marked "display only" shows a state and takes no change.'],
      [{ key: 'autoOutput' }, 'Not done: the screen has no control "autoOutput"; screen.look lists them. open_screen without arguments lists the controls of the open screen with their kinds and values.'],
      [{ key: 'fluidAutoOutput' }, 'Not done: more than one control is called "fluidAutoOutput": give its full key and its panel. open_screen without arguments lists the controls of the open screen with their kinds and values.'],
      [{ key: 'outputMode', value: 'BOTH' }, 'Not done: "outputMode" is one of: [NONE, ITEMS, FLUIDS]. open_screen without arguments lists the controls of the open screen with their kinds and values.'],
      [{ key: 'limit' }, 'Not done: "limit" is not something a click works; set its value instead. open_screen without arguments lists the controls of the open screen with their kinds and values.'],
      [{ key: 'limit', value: 5, right: true }, '"right" and "shift" are for pressing; with "value" the control is set, not pressed.'],
    ]
    for (const [input, expected] of cases) {
      assert.equal(await fails(modelCalls(h, 'use_control', input)), expected)
    }
    assert.deepEqual(h.state, { autoOutput: false, coverOpen: false, mode: 'NONE', limit: 0, label: '' })
  })

  it('The programmed circuit setting (what happened to the owner: after a batch was put in and left the assembler kept circuit 1, and nothing could set it back): listed as a circuit control with its current number; setting 0 means no circuit, and the body gets 0', async ({ h }) => {
    let circuit = 1
    const assembler = () => ({
      open: true,
      screen: 'ModularContainer',
      slotCount: 48,
      slots: [{ slot: 0 }, { slot: 1, takesNothing: true }],
      controls: [
        { panel: 'basicmachine.assembler.tier.03', key: 'powerSwitch:0', kind: 'switch', value: true },
        { panel: 'basicmachine.assembler.tier.03', key: 'ghostCircuitIndex:0', kind: 'text', value: String(circuit), readOnly: true },
        { panel: 'basicmachine.assembler.tier.03', key: 'item_slot:ghost_circuit:0', kind: 'circuit', value: circuit, range: '0 (none) or 1-24' },
      ],
    })
    h.game.handlers['screen.open'] = assembler
    h.game.handlers['screen.set'] = (p) => {
      circuit = Number(p.value)
      return assembler()
    }
    const opened = await opens(h)
    assert.ok(opened.includes('- item_slot:ghost_circuit:0 [programmed circuit]: 1; use_control with value 0 (none) or 1–24 sets it'), opened.join('\n'))
    const set = (await modelCalls(h, 'use_control', { key: 'item_slot:ghost_circuit:0', value: 0 })).content.split('\n')
    assert.ok(set.includes('- item_slot:ghost_circuit:0 [programmed circuit]: none; use_control with value 0 (none) or 1–24 sets it'), set.join('\n'))
    assert.deepEqual(h.game.callsOf('screen.set'), [{ bot: 'Alu', key: 'item_slot:ghost_circuit:0', value: 0 }])
  })

  it('The slots of GregTech machines are marked by purpose (what happened to the owner: it guessed that the assembler holds 16 slots, 9 minus the circuit, 9, three different answers): how many input, output, special and battery slots there are and which numbers they have; the programmed circuit is a setting and takes no input slot; list_containers counts by input and output slots too, no longer by the size of the whole inventory', async ({ h }) => {
    const P = 'basicmachine.assembler.tier.03'
    // How the GUI of an advanced assembler on the test server looks, copied as it was: 0 special slot (the 3rd in the
    // machine), 1 battery slot (the 1st), 2–10 input slots (5th–13th), 11 output slot (the 14th)
    h.game.handlers['screen.open'] = () => ({
      open: true,
      screen: 'ModularContainer',
      slotCount: 48,
      slots: [
        { slot: 0, index: 3, role: 'special' },
        { slot: 1, index: 1, role: 'battery' },
        ...Array.from({ length: 9 }, (_, n) => ({ slot: 2 + n, index: 5 + n, role: 'input', ...(n === 0 ? { item: { id: 'minecraft:gravel', meta: 0, count: 64, name: 'Gravel' } } : {}) })),
        { slot: 11, index: 14, role: 'output', takesNothing: true },
      ],
      controls: [{ panel: P, key: 'auto_sync:basicmachine.assembler.tier.03:2', kind: 'circuit', value: 24, range: '0 (none) or 1-24' }],
    })
    const lines = await opens(h)
    assert.deepEqual(lines.slice(1, 8), [
      'Its slots (12):',
      'Of these, by what the machine uses them for: 9 input (slots 2–10), 1 output (slot 11), 1 special (slot 0), 1 battery (slot 1). The programmed circuit is not one of them: it is a setting of its own (the [programmed circuit] control below), so it takes no input slot.',
      '- slot 0 (SPECIAL: the one extra item some recipes read, such as a mold or a data stick; not an input slot): empty',
      '- slot 1 (BATTERY: a battery that powers the machine or that it charges; not an input slot): empty',
      '- slot 2 (INPUT): 64× Gravel [minecraft:gravel]',
      '- slots 3–10 (INPUT): empty (8)',
      '- slot 11 (OUTPUT: products appear here): empty',
    ])
    h.game.handlers['world.containers'] = () => ({
      containers: [
        { x: -536, y: 69, z: 40, id: 'gregtech:gt.blockmachines', name: 'Advanced Assembling Machine II', kind: 'machine', slots: 16, usedSlots: 1, machineSlots: { inputs: 9, inputsUsed: 1, outputs: 1, outputsUsed: 0, circuit: 24 }, items: [{ id: 'minecraft:gravel', meta: 0, count: 64, name: 'Gravel' }] },
        { x: -535, y: 69, z: 40, id: 'gregtech:gt.blockmachines', name: 'Output Bus (LV)', kind: 'machine', slots: 4, usedSlots: 0, machineSlots: { slots: 4, slotsUsed: 0 }, items: [] },
      ],
      total: 2,
      offset: 0,
    })
    const listed = (await modelCalls(h, 'list_containers', { at: { x: -536, y: 69, z: 40 }, radius: 2 })).content
    assert.match(listed, /\(-536,69,40\) Advanced Assembling Machine II \[gregtech:gt\.blockmachines\] \[machine\] input slots 1\/9 used, output slots 0\/1 used \(programmed circuit 24 set \(a setting of its own, not in a slot\)\): 64× minecraft:gravel "Gravel"/)
    assert.match(listed, /\(-535,69,40\) Output Bus \(LV\) \[gregtech:gt\.blockmachines\] \[machine\] 0\/4 slots used: empty/)
    assert.equal(/16 slots/.test(listed), false)
  })

  it('Pressing without a screen open: it is told to open one first', async ({ h }) => {
    h.game.refuse('screen.press', 'bad_request', 'no screen is open; open one first')
    assert.equal(await fails(modelCalls(h, 'use_control', { key: 'fluidAutoOutput' })), 'No screen is open: open_screen opens one and lists its controls.')
  })

  it('A screen without any controls (not made that way): only the slots are listed, without making up a section; with neither slots nor controls that is said truthfully', async ({ h }) => {
    h.game.handlers['screen.open'] = () => ({ open: true, screen: 'Chest', slotCount: 63, slots: [{ slot: 0, item: PLATE }] })
    await ok(modelCalls(h, 'open_screen', { at: EXTRACTOR }), without(/controls/i))
    h.game.handlers['screen.open'] = () => ({ open: true, screen: 'Odd', slotCount: 36, slots: [] })
    assert.equal((await opens(h))[1], 'It has no slots of its own, and lists no other controls (a screen whose buttons are not listed cannot be pressed from here).')
  })

  it('Pressing and setting are hands-on: only the work line has this tool; when the talk line calls it nothing is run and it is told truthfully to give it to the work line; in a routine it can be called as well', async ({ h }) => {
    const talk = await lineCalls(h, 'talk', 'use_control', { key: 'fluidAutoOutput' })
    assert.deepEqual([talk.isError, talk.content], [true, 'Not done: "use_control" acts with the body, and only the work line does that: hand it over with tell_work_line (the work line has use_control).'])
    assert.equal(h.game.callsOf('screen.press').length, 0)
    // Routine: open the GUI, see whether the switch is off, and turn it on if it is
    h.llm.enqueue(
      reply('', [{ name: 'start_routine', input: { code: `const s = await tool('open_screen', { at: ${JSON.stringify(EXTRACTOR)} })
const sw = s.data.controls.find((c) => c.key === 'fluidAutoOutput:0' && c.panel === '${PANEL}')
if (sw.value === false) await tool('use_control', { key: sw.key, panel: sw.panel })
const after = await tool('close_screen')
return [sw.value, after.ok]` } }]),
      reply(''),
    )
    h.agent.handleEvent(told("Turn on the extractor's fluid auto output"))
    await waitFor('the routine finished', () => h.agent.status().routine?.status !== 'running' && h.agent.status().routine !== undefined)
    assert.deepEqual([h.agent.status().routine!.status, h.state.autoOutput, h.game.callsOf('screen.press')], ['done', true, [{ bot: 'Alu', key: 'fluidAutoOutput:0', panel: PANEL }]])
  })
})

describe('what a slot is for and where it is drawn', () => {
  // Feedback entry: in a part builder, slot 2 got the binding pattern and slot 3 cobblestone, and the output slot
  // stayed empty. Slots 2 and 3 are material slots, and the pattern belongs in 0 and 1, which accept only patterns;
  // when no pattern is carried,
  // the body tries cobblestone, coal and the like, none are accepted, and it reported them as "accepts nothing"
  // (which the brain worded as OUTPUT). Below is what the body gave on the test server after placing things that way.
  const PART_BUILDER = { x: -500, y: 64, z: 88 }
  const PATTERN_SLOT = { class: 'SlotPattern', takes: [], accepts: [{ id: 'TConstruct:metalPattern', meta: 0, name: 'Ingot Cast' }, { id: 'TConstruct:clayPattern', meta: 0, name: 'Ingot Clay Cast' }, { id: 'TConstruct:Pattern', meta: 0, name: 'Shuriken Pattern' }, { id: 'TConstruct:Cast', meta: 0, name: 'Shuriken Cast' }] }
  const OUT = { class: 'SlotOnlyTake', takesNothing: true }
  const partBuilder = {
    open: true,
    screen: 'PartCrafterContainer',
    slotCount: 44,
    slots: [
      { slot: 0, x: 40, y: 27, ...PATTERN_SLOT },
      { slot: 1, x: 40, y: 45, ...PATTERN_SLOT },
      { slot: 2, x: 58, y: 27, item: { id: 'TConstruct:woodPattern', meta: 9, count: 1, name: 'Tool Binding Pattern' } },
      { slot: 3, x: 58, y: 45, item: { id: 'minecraft:cobblestone', meta: 0, count: 8, name: 'Cobblestone' } },
      { slot: 4, x: 102, y: 27, ...OUT },
      { slot: 5, x: 120, y: 27, ...OUT },
      { slot: 6, x: 102, y: 45, ...OUT },
      { slot: 7, x: 120, y: 45, ...OUT },
    ],
  }

  it("The part crafting table (feedback book: with a mold and cobblestone put into slots 2 and 3 the product slot stayed empty, and the purposes of the slots couldn't be told apart): the two slots that take only molds say their kind and which things they take and no longer count as output slots; how the screen is laid out row by row (mold slots, material slots, two output slots) is written at the end", async ({ h }) => {
    assert.deepEqual(await opens(h, partBuilder, PART_BUILDER), [
      'Screen "PartCrafterContainer" is open (44 slots in all).',
      'Its slots (8):',
      '- slots 0–1 [SlotPattern] (takes only some things; of what you carry: none; it takes e.g. Ingot Cast [TConstruct:metalPattern], Ingot Clay Cast [TConstruct:clayPattern], Shuriken Pattern [TConstruct:Pattern], Shuriken Cast [TConstruct:Cast]): empty (2)',
      '- slot 2: 1× Tool Binding Pattern [TConstruct:woodPattern/9]',
      '- slot 3: 8× Cobblestone [minecraft:cobblestone]',
      '- slot 4 [SlotOnlyTake] (OUTPUT: products appear here, nothing can be put in): empty',
      '- slot 5 [SlotOnlyTake] (OUTPUT: products appear here, nothing can be put in): empty',
      '- slot 6 [SlotOnlyTake] (OUTPUT: products appear here, nothing can be put in): empty',
      '- slot 7 [SlotOnlyTake] (OUTPUT: products appear here, nothing can be put in): empty',
      'Where the screen draws them (pixels from its top left; rows top to bottom, each left to right, slot numbers): y 27: 0 (x 40), 2 (x 58), 4–5 (x 102–120); y 45: 1 (x 40), 3 (x 58), 6–7 (x 102–120)',
      'Your own inventory is empty.',
      'Nothing on your cursor.',
    ])
  })

  it('GregTech\'s screens place their slots themselves: the body gives no positions, and the line "where it is drawn" isn\'t written', async ({ h }) => {
    const lines = await opens(h, { open: true, screen: 'ModularContainer', slotCount: 40, slots: [{ slot: 0, class: 'MachineModularSlot', index: 5, role: 'input' }, { slot: 1, class: 'MachineModularSlot', index: 6, role: 'output', takesNothing: true }] })
    assert.deepEqual(lines.slice(2, 5), ['Of these, by what the machine uses them for: 1 input (slot 0), 1 output (slot 1).', '- slot 0 [MachineModularSlot] (INPUT): empty', '- slot 1 [MachineModularSlot] (OUTPUT: products appear here): empty'])
    assert.equal(lines.some((l) => l.startsWith('Where the screen draws them')), false)
  })
})

describe("the server's own protection", () => {
  it('A block inside spawn protection can\'t be opened (the body used to report only "no screen"): the model sees the body\'s own words: it is the server\'s spawn protection, with the spawn point and the range; the sentence added only says that trying again is the same, and not that other players could do it', async ({ h }) => {
    // The body's own words on the test server (spawn-protection=1, spawn at (-136, 154))
    const said =
      "opening that was refused: the server's spawn protection covers the block at (-137,70,154): in the overworld, within 1 block(s) of the world spawn (-136, 154), that is x -137 to -135 and z 153 to 155 at every height, a player who is not a server operator can neither click, dig nor place, and the bot is not an operator"
    h.game.refuse('screen.open', 'denied', said)
    assert.equal(await fails(modelCalls(h, 'open_screen', { at: { x: -137, y: 70, z: 154 } })), `denied: ${said} (The server refused this; asking again gives the same answer.)`)
  })
})

describe('values on GregTech single-block machine screens that are only for drawing', () => {
  // The LV assembler on the test server (as the body gave it). ghostCircuitIndex is always the circuit number minus
  // one (-1 when unset); auto_sync…:0 is how far this round is, and when idle 0/0 is NaN.
  // In the log the bot recorded "ghost shows 10" along with circuit 11, and kept copying NaN around as a value.
  const ASM = 'basicmachine.assembler.tier.01'
  const assembler = (circuit: number, progress: string) => ({
    open: true,
    screen: 'ModularContainer',
    slotCount: 45,
    slots: [],
    controls: [
      { panel: ASM, key: 'powerfail:0', kind: 'switch', value: false, readOnly: true },
      { panel: ASM, key: 'ghostCircuitIndex:0', kind: 'text', value: String(circuit - 1), readOnly: true },
      { panel: ASM, key: `auto_sync:${ASM}:0`, kind: 'text', value: progress, readOnly: true },
      { panel: ASM, key: `auto_sync:${ASM}:2`, kind: 'circuit', value: circuit, range: '0 (none) or 1-24' },
    ],
  })

  it("With a circuit control its shadow ghostCircuitIndex isn't listed any more; read-only numbers are written as numbers (NaN as having no value now, long decimals with three places); data has all of them as before", async ({ h }) => {
    const idle = await opens(h, assembler(0, 'NaN'))
    const at = idle.indexOf(`on panel "${ASM}":`)
    assert.deepEqual(idle.slice(at - 1, at + 4), [
      "Its controls besides slots (3; use_control works them by name):",
      `on panel "${ASM}":`,
      '- powerfail:0 [switch, display only]: off',
      `- auto_sync:${ASM}:0 [number, display only]: no value now`,
      `- auto_sync:${ASM}:2 [programmed circuit]: none; use_control with value 0 (none) or 1–24 sets it`,
    ])
    h.game.handlers['screen.open'] = () => assembler(5, '0.11333333333333333')
    const running = await modelCalls(h, 'open_screen', { at: EXTRACTOR })
    assert.match(running.content, new RegExp(`\\n- auto_sync:${ASM.replace(/\./g, '\\.')}:0 \\[number, display only\\]: 0\\.113\\n`))
    assert.doesNotMatch(running.content, /ghostCircuitIndex/)
    const value = await routine(h, `const r = await tool('open_screen', { at: ${JSON.stringify(EXTRACTOR)} }); return r.data.controls.map((c) => c.key)`)
    assert.deepEqual(value, ['powerfail:0', 'ghostCircuitIndex:0', `auto_sync:${ASM}:0`, `auto_sync:${ASM}:2`])
  })

  it("How numbers in read-only text are written: Infinity stays, very small numbers aren't rounded to 0, integers are unchanged, lowercase infinity is text", async ({ h }) => {
    const shownFor = async (value: string, readOnly = true): Promise<string> => {
      const line = (await opens(h, { open: true, screen: 'ModularContainer', slotCount: 0, slots: [], controls: [{ panel: ASM, key: 'v', kind: 'text', value, ...(readOnly ? { readOnly } : {}) }] })).find((l) => l.startsWith('- v '))
      assert.ok(line, `no line for ${value}`)
      return line
    }
    const cases: Array<[string, string]> = [
      ['NaN', '- v [number, display only]: no value now'],
      ['Infinity', '- v [number, display only]: Infinity'],
      ['-Infinity', '- v [number, display only]: -Infinity'],
      ['0.0002', '- v [number, display only]: 0.0002'],
      ['-0.0002', '- v [number, display only]: -0.0002'],
      ['1.234e-7', '- v [number, display only]: 1.23e-7'],
      ['0.001', '- v [number, display only]: 0.001'],
      ['0.11333333333333333', '- v [number, display only]: 0.113'],
      ['0.9996', '- v [number, display only]: 0.999'],
      ['-0.9996', '- v [number, display only]: -0.999'],
      ['0.29', '- v [number, display only]: 0.29'],
      ['0.0000', '- v [number, display only]: 0'],
      ['9007199254740993', '- v [number, display only]: 9007199254740993'],
      ['-12345678901234567890', '- v [number, display only]: -12345678901234567890'],
      ['infinity', '- v [text, display only]: "infinity"'],
      ['nan', '- v [text, display only]: "nan"'],
      ['Running', '- v [text, display only]: "Running"'],
    ]
    for (const [value, line] of cases) assert.equal(await shownFor(value), line, value)
  })

  it('An editable text control that holds digits is still [text]', async ({ h }) => {
    const name = { panel: ASM, key: 'name', kind: 'text', value: '0.11333333333333333' }
    assert.ok((await opens(h, { open: true, screen: 'ModularContainer', slotCount: 0, slots: [], controls: [name] })).includes('- name [text]: "0.11333333333333333"'))
  })

  const [powerfail, ghostIndex, progress, circuit] = assembler(3, '0.5').controls
  const filler = Array.from({ length: 80 }, (_, i) => ({ panel: ASM, key: `filler:${i}`, kind: 'switch', value: false, readOnly: true }))
  it.for([
    ['On a screen without a circuit control, one called ghostCircuitIndex is listed as usual', [powerfail, ghostIndex, progress], 3],
    ["When the circuit control's number can't be read, ghostCircuitIndex is the only number the model can see and is listed as usual", [powerfail, ghostIndex, progress, { ...circuit, value: undefined, unreadable: true }], 4],
    ["When the circuit control comes after the first 80 and isn't listed, ghostCircuitIndex is listed as usual", [powerfail, ghostIndex, progress, ...filler, circuit], 84],
  ] as const)('%s', async ([, controls, count], { h }) => {
    const lines = await opens(h, { ...assembler(3, '0.5'), controls })
    assert.ok(lines.includes('- ghostCircuitIndex:0 [number, display only]: 2'))
    assert.ok(lines.some((line) => line.startsWith(`Its controls besides slots (${count};`)))
    if (count > 80) assert.ok(!lines.some((line) => line.includes('programmed circuit')))
  })
})

describe("a machine's own auto output", () => {
  // The compressor on the test server: item auto output on, output side facing down onto an input bus (as the body
  // gave it)
  const COMPRESSOR = { x: -532, y: 72, z: 58, name: 'Basic Compressor', id: 'gregtech:gt.blockmachines', meta: 241, recipes: 'Compressor', recipeKey: 'gt.recipe.compressor', tier: 'LV', inputSlots: 1, outputSlots: 1, active: false, storedEU: 2048, inputVoltage: 32, autoOutput: { items: true, fluids: false, side: 'down', to: { x: -532, y: 71, z: 58, name: 'Input Bus (LV)' } } }

  it('find_machines: a machine with auto output on says from which face the products leave and into what; when the output face is the front it says truthfully that nothing can be pushed out', async ({ h }) => {
    h.game.handlers['world.machines'] = () => ({ machines: [COMPRESSOR, { ...COMPRESSOR, x: -530, autoOutput: { items: true, fluids: true, outputFaceIsFront: true } }], total: 2 })
    const lines = (await modelCalls(h, 'find_machines', {})).content.split('\n')
    assert.equal(lines[1], '- (-532,72,58) "Basic Compressor": runs Compressor recipes, tier LV, 1 input slot(s), 1 output slot(s), has power (2048 EU stored), AUTO-OUTPUT of items on: what it makes leaves by its down face, into Input Bus (LV) at (-532,71,58), idle')
    assert.equal(lines[2], '- (-530,72,58) "Basic Compressor": runs Compressor recipes, tier LV, 1 input slot(s), 1 output slot(s), has power (2048 EU stored), auto-output of items and fluids on, but its output face is its front, so nothing is pushed out, idle')
  })
})

describe('processing with a fluid as the product', () => {
  it("An old fluid extractor's receipt has only the tank contents: display name and remaining amount are reported, without copying the old body's explanation that calls the tank contents a product", async ({ h }) => {
    h.llm.enqueue(reply('', [{ name: 'process_items', input: { machine: EXTRACTOR, inputs: [{ id: GT, meta: 17305, count: 2 }] } }]), reply(''))
    await hears(h, told('Melt the two steel plates'))
    const before = h.llm.requests.length
    h.llm.enqueue(reply(''))
    h.agent.handleEvent(
      taskEnded('t1', 'done', {
        type: 'process',
        result: {
          put: 2,
          outputs: [],
          freeSlots: 35,
          note: 'the machine ran and gave no item: what it made is a fluid, which stays in its tank (fluids shows what is there now)',
          fluids: [{ fluid: 'molten.steel', name: 'Molten Steel', amount: 288, capacity: 32000 }, { amount: 0, capacity: 16000 }],
        },
      }),
    )
    await h.agent.whenIdle()
    const woken = h.llm.lastUserText(before)
    assert.match(
      woken,
      /Task t1 \(process\) finished\. Result: put 2 item\(s\) into the machine; net inventory gain: none; tank stock at end: 288 of 32000 mB Molten Steel \[fluid molten\.steel\]; empty \(holds up to 16000 mB\); freeSlots 35$/m,
    )
    // The body's English note says the same thing and isn't pasted again
    assert.equal(woken.includes('fluids shows what is there now'), false)
  })

  it("What a multiblock (distillation tower) makes is in the output hatches: the result has a sentence per hatch with where and how much; the data a routine gets on waiting for this task has the fluid's display name", async ({ h }) => {
    const HATCHES = [
      { x: -518, y: 70, z: 58, name: 'Output Hatch (HV)', kind: 'output hatch', capacity: 16000, fluid: 'molten.steel', fluidName: 'Molten Steel', amount: 1000 },
      { x: -518, y: 71, z: 58, name: 'Output Hatch (HV)', kind: 'output hatch', capacity: 16000 },
    ]
    h.llm.enqueue(reply('', [{ name: 'start_routine', input: { code: `const r = await tool('process_items', { machine: { x: -518, y: 69, z: 56 }, inputs: [{ id: '${GT}/17305', count: 1 }] }); return { ok: r.ok, text: r.text, fluids: r.data.result.fluids }` } }]), reply(''))
    h.agent.handleEvent(told('Start a batch'))
    await waitFor('the routine started its task', () => h.game.callsOf('task.start').length >= 1)
    assert.equal(h.game.callsOf('task.start').length, 1)
    h.agent.handleEvent(taskEnded('t1', 'done', { type: 'process', result: { put: 1, outputs: [], note: 'the machine ran and gave no item: what it made is a fluid, which stays in its output hatches (fluids shows what is there now)', fluids: HATCHES } }))
    await waitFor('the routine finished', () => h.agent.status().routine?.status === 'done')
    const got = JSON.parse(h.agent.status().routine!.value!)
    assert.equal(got.ok, true)
    assert.match(got.text, /; tank stock at end: output hatch \(-518,70,58\): 1000 of 16000 mB Molten Steel \[fluid molten\.steel\]; output hatch \(-518,71,58\): empty \(holds up to 16000 mB\)/)
    assert.deepEqual(got.fluids, [{ ...HATCHES[0], fluidName: 'Molten Steel' }, HATCHES[1]])
  })

  it("Processing that gives items is as before: the result doesn't mention fluids", async ({ h }) => {
    h.llm.enqueue(reply('', [{ name: 'process_items', input: { machine: EXTRACTOR, inputs: [{ id: GT, meta: 17305, count: 2 }] } }]), reply(''))
    await hears(h, told('Process'))
    const before = h.llm.requests.length
    h.llm.enqueue(reply(''))
    await hears(h, taskEnded('t1', 'done', { type: 'process', result: { put: 2, outputs: [{ id: GT, meta: 32322, name: 'Mold (Ring)', count: 1 }], freeSlots: 34 } }))
    assert.match(h.llm.lastUserText(before), /Task t1 \(process\) finished\. Result: put 2 item\(s\) into the machine; net inventory gain: 1× gregtech:gt\.metaitem\.01\/32322 "Mold \(Ring\)"; freeSlots 34$/m)
  })
})

describe('a screen opened for one action, and a screen left open', () => {
  const COAL = { id: 'minecraft:coal', meta: 0, count: 8, name: 'Coal' }
  const methods = (h: AgentHarness, from: number): string[] => h.game.calls.slice(from).map((c) => c.method).filter((m) => m.startsWith('screen.'))

  it('use_control with "at": one call opens that block\'s screen with the click open_screen makes, works the control, closes the screen and says so; the screen shown is the one after the action', async ({ h }) => {
    h.game.handlers['screen.close'] = () => ({ open: false })
    const from = h.game.calls.length
    const lines = (await ok(modelCalls(h, 'use_control', { at: EXTRACTOR, side: 'west', sneak: true, key: 'fluidAutoOutput', panel: PANEL }))).split('\n')
    assert.deepEqual(methods(h, from), ['screen.open', 'screen.press', 'screen.close'])
    assert.deepEqual(h.game.callsOf('screen.open').at(-1), { bot: 'Alu', ...EXTRACTOR, side: 'west', sneak: true, walkMs: 4000, waitMs: 4000 })
    assert.equal(lines[0], 'Screen "Basic Fluid Extractor" is open (38 slots in all).')
    assert.ok(lines.includes('- fluidAutoOutput:0 [switch]: on'))
    assert.equal(lines.at(-1), 'The screen was closed again.')
    assert.equal(h.state.autoOutput, true)
    // Set with a value, the same way
    await ok(modelCalls(h, 'use_control', { at: EXTRACTOR, key: 'limit', value: 16 }), /\n- limit:0 \[number\]: 16\n/, /\nThe screen was closed again\.$/)
    assert.deepEqual(h.game.callsOf('screen.set').at(-1), { bot: 'Alu', key: 'limit', value: 16 })
    // Without "at" nothing is opened or closed: the action is on the screen that is open
    const before = h.game.calls.length
    await ok(modelCalls(h, 'use_control', { key: 'limit', value: 8 }))
    assert.deepEqual(methods(h, before), ['screen.set'])
  })

  it('use_control with "at" while another screen is open: the body closes that one for the new one, and the result says which was closed and where the cursor\'s item went', async ({ h }) => {
    h.game.handlers['screen.open'] = () => ({ ...screen(h.state), closedScreen: { screen: 'ContainerChest', cursor: { ...COAL, dropped: 3 } } })
    h.game.handlers['screen.close'] = () => ({ open: false })
    const lines = (await ok(modelCalls(h, 'use_control', { at: EXTRACTOR, key: 'cover_panel_west' }))).split('\n')
    assert.equal(lines[0], 'The screen you had open (ContainerChest) was closed first; of 8× minecraft:coal "Coal" on your cursor, 3 did not fit in your inventory and were dropped at your feet.')
    assert.equal(lines[1], 'Screen "Basic Fluid Extractor" is open (47 slots in all).')
    assert.equal(lines.at(-1), 'The screen was closed again.')
  })

  it('use_control with "at" that cannot be done: when no screen opens the answer is open_screen\'s and nothing is pressed; when the control refuses, the refusal comes with the screen that opened, and the screen is closed all the same', async ({ h }) => {
    h.game.handlers['screen.close'] = () => ({ open: false })
    h.game.refuse('screen.open', 'out_of_reach', 'the block is out of reach; go next to it first')
    assert.equal(await fails(modelCalls(h, 'use_control', { at: EXTRACTOR, key: 'limit', value: 1 })), 'That block is out of reach (the block is out of reach; go next to it first). Walk next to it first (go_to), then open it.')
    assert.equal(h.game.callsOf('screen.set').length, 0)
    h.game.handlers['screen.open'] = () => screen(h.state)
    const from = h.game.calls.length
    const refused = (await fails(modelCalls(h, 'use_control', { at: EXTRACTOR, key: 'autoOutput' }))).split('\n')
    assert.deepEqual(methods(h, from), ['screen.open', 'screen.press', 'screen.close'])
    assert.equal(refused[0], 'Not done: the screen has no control "autoOutput"; screen.look lists them. open_screen without arguments lists the controls of the open screen with their kinds and values.')
    assert.deepEqual(refused.slice(1, 3), ['The screen that opened:', 'Screen "Basic Fluid Extractor" is open (38 slots in all).'])
    assert.ok(refused.includes('- fluidAutoOutput:0 [switch]: off'))
    assert.equal(refused.at(-1), 'The screen was closed again.')
    // How to click is said of a block: without "at" there is none
    assert.equal(await fails(modelCalls(h, 'use_control', { key: 'limit', value: 1, side: 'west' })), '"side", "hit" and "sneak" say how to click a block: give the block as "at".')
    assert.equal(await fails(modelCalls(h, 'click_slot', { slot: 0, sneak: true })), '"side", "hit" and "sneak" say how to click a block: give the block as "at".')
  })

  it('click_slot with "at": opens, clicks and closes in one call; what the click left on the cursor goes back into the inventory as the screen closes, and the result says so', async ({ h }) => {
    h.game.handlers['screen.click'] = () => ({ ...screen(h.state), cursor: COAL })
    h.game.handlers['screen.close'] = () => ({ open: false, cursor: COAL })
    const from = h.game.calls.length
    const lines = (await ok(modelCalls(h, 'click_slot', { at: EXTRACTOR, slot: 0, shift: true }))).split('\n')
    assert.deepEqual(methods(h, from), ['screen.open', 'screen.click', 'screen.close'])
    assert.deepEqual(h.game.callsOf('screen.click').at(-1), { bot: 'Alu', slot: 0, shift: true })
    assert.equal(lines.at(-1), 'The screen was closed again; 8× minecraft:coal "Coal" on your cursor went back into your inventory.')
  })

  it('A screen left open when a task starts: the body closes it first, and the answer to starting the task says which screen that was and where the cursor\'s item went; a queued task, which closes it when its turn comes, says so with its outcome', async ({ h }) => {
    const closedScreen = { screen: 'Basic Fluid Extractor', cursor: COAL, atRequest: true }
    const said = 'The screen you had open (Basic Fluid Extractor) was closed first; 8× minecraft:coal "Coal" on your cursor went back into your inventory.'
    const start = h.game.handlers['task.start']!
    h.game.handlers['task.start'] = (p) => {
      const answer = start(p) as { task: Record<string, unknown> }
      return { ...answer, task: { ...answer.task, closedScreen } }
    }
    const started = await ok(modelCalls(h, 'go_to', { x: 1, y: 64, z: 1 }))
    assert.equal(started, `${said}\nTask t1 (goto) started. Its outcome comes to you by itself when it ends.`)
    const before = h.llm.requests.length
    h.llm.enqueue(reply(''))
    await hears(h, taskEnded('t1', 'done', { type: 'goto', closedScreen, result: { block: { x: 1, y: 64, z: 1 } } }))
    assert.equal(h.llm.lastUserText(before).includes('was closed first'), false)
    const later = h.llm.requests.length
    h.llm.enqueue(reply(''))
    await hears(h, taskEnded('t2', 'done', { type: 'goto', closedScreen: { screen: 'Basic Fluid Extractor', cursor: COAL }, result: { block: { x: 1, y: 64, z: 1 } } }))
    assert.match(h.llm.lastUserText(later), new RegExp(`Task t2 \\(goto\\) finished\\.[^\\n]*\\n${said.replace(/[()]/g, '\\$&')}$`, 'm'))
  })

  it('Whatever the tool: when an answer of the body says it closed a screen for what the tool did (the quest book pressed), the tool\'s result starts with that', async ({ h }) => {
    h.game.handlers['quest.claim'] = () => ({ closedScreen: { screen: 'ContainerChest' } })
    const claims: Tool = { name: 'claims', description: 'Presses claim.', inputSchema: obj({}), run: async (ctx) => { await ctx.bridge.questClaim(ctx.botName, '12'); return 'Claimed.' } }
    const ctx = toolContext(h.game, tmpDir().dir)
    assert.deepEqual(await runTool([claims], ctx, 'claims', {}), { content: 'The screen you had open (ContainerChest) was closed first.\nClaimed.' })
    h.game.handlers['quest.claim'] = () => ({})
    assert.deepEqual(await runTool([claims], ctx, 'claims', {}), { content: 'Claimed.' })
  })

  it('open_screen while another screen is open says which one was closed for it; close_screen says where the cursor\'s item went', async ({ h }) => {
    h.game.handlers['screen.open'] = () => ({ ...screen(h.state), closedScreen: { screen: 'BookEditor', book: { written: true, pages: 2 } } })
    const opened = (await ok(modelCalls(h, 'open_screen', { at: EXTRACTOR }))).split('\n')
    assert.deepEqual(opened.slice(0, 2), ['The screen you had open (BookEditor) was closed first; the book now holds 2 page(s).', 'Screen "Basic Fluid Extractor" is open (38 slots in all).'])
    h.game.handlers['screen.close'] = () => ({ open: false, cursor: { ...COAL, dropped: 8 } })
    assert.equal(await ok(modelCalls(h, 'close_screen')), 'The screen is closed. 8× minecraft:coal "Coal" on your cursor did not fit in your inventory and was dropped at your feet.')
  })

  it('Follow-up actions on an open screen summarize unchanged player inventory, static slot coordinates, long choice lists, and large button sets, and re-expand whenever they change or open_screen is called again', async ({ h }) => {
    let page = 1
    let trade = 'none'
    let bought = 0
    const pageOptions = (p: number) =>
      Array.from({ length: 8 }, (_, i) => `${i + 1}: 64× Page${p} Ingot Variant #${i + 1} for ${i + 2} technician coin(s) [can buy]`)
    const buttons = Array.from({ length: 10 }, (_, i) => ({ panel: 'vending', key: `quick:${i}`, kind: 'button', label: `Quick Preset ${i}` }))
    const vendingState = () => ({
      open: true,
      screen: 'MTEVendingMachineGui',
      slotCount: 38,
      slots: [
        { slot: 0, x: 8, y: 18 },
        { slot: 1, x: 26, y: 18, takesNothing: true },
        { slot: 2, own: true, item: { id: 'minecraft:cobblestone', meta: 0, count: 64, name: 'Cobblestone' } },
        ...(bought > 0 ? [{ slot: 3, own: true, item: { id: GT, meta: 17305, count: bought, name: 'Steel Plate' } }] : []),
      ],
      controls: [
        { panel: 'vending', key: 'tradePage:0', kind: 'number', value: page },
        { panel: 'vending', key: 'trade:0', kind: 'choice', value: trade, options: pageOptions(page), more: 5 },
        { panel: 'vending', key: 'buy', kind: 'button', label: 'buy once' },
        ...buttons,
      ],
    })
    h.game.handlers['screen.open'] = vendingState
    h.game.handlers['screen.look'] = vendingState
    h.game.handlers['screen.set'] = (p) => {
      if (p.key === 'trade') trade = pageOptions(page)[Number(p.value) - 1] ?? String(p.value)
      if (p.key === 'tradePage') page = Number(p.value)
      return vendingState()
    }
    h.game.handlers['screen.press'] = (p) => {
      if (p.key === 'buy') bought += 4
      return vendingState()
    }

    const first = (await ok(modelCalls(h, 'open_screen', { at: EXTRACTOR }))).split('\n')
    assert.ok(first.some((l) => l.startsWith('Where the screen draws them')))
    assert.ok(first.some((l) => l.includes('Page1 Ingot Variant #8')))
    assert.ok(first.some((l) => l.includes('- quick:9 [button]: "Quick Preset 9"')))
    assert.ok(first.includes('Your own inventory (only the slots holding something):'))

    // Selecting a trade on the same page: options, 10 preset buttons, slot layout, and inventory are all unchanged
    const picked = await ok(modelCalls(h, 'use_control', { key: 'trade', value: '2' }))
    assert.equal(picked.includes('Where the screen draws them'), false)
    assert.match(picked, /- trade:0 \[choice\]: "2: 64× Page1 Ingot Variant #2[^"]*" \(13 options unchanged; open_screen lists them\)/)
    assert.ok(picked.includes('- (11 buttons unchanged; open_screen lists them)'), picked)
    assert.ok(picked.includes('Your own inventory: unchanged (1 occupied slot; open_screen lists them).'), picked)

    // Buying changes the player's inventory -> inventory expands in full while options/buttons stay summarized
    const afterBuy = await ok(modelCalls(h, 'use_control', { key: 'buy' }))
    assert.ok(afterBuy.includes('Your own inventory (only the slots holding something):'), afterBuy)
    assert.ok(afterBuy.includes('- slot 3: 4× Steel Plate [gregtech:gt.metaitem.01/17305]'), afterBuy)
    assert.ok(afterBuy.includes('(13 options unchanged; open_screen lists them)'), afterBuy)

    // Switching page changes options -> new page's options print in full while unchanged 2-slot inventory summarizes
    const page2 = await ok(modelCalls(h, 'use_control', { key: 'tradePage', value: '2' }))
    assert.ok(page2.includes('Page2 Ingot Variant #8'), page2)
    assert.ok(page2.includes('Your own inventory: unchanged (2 occupied slots; open_screen lists them).'), page2)

    // open_screen without arguments always restores the full unfiltered view
    const full = await ok(modelCalls(h, 'open_screen', {}))
    assert.ok(full.includes('Where the screen draws them'))
    assert.ok(full.includes('- quick:9 [button]: "Quick Preset 9"'))
    assert.ok(full.includes('Your own inventory (only the slots holding something):'))
  })
})
