// The system prompt stays fixed through a conversation (agent/shown.ts): when memory, manuals or base methods change,
// the prompt cache must stay valid, and the changes are written at the start of the next turn.

import assert from 'node:assert/strict'
import { describe, it as base } from 'vitest'
import { dropOldStates } from '../src/agent/compaction.ts'
import { lineCalls, llmDown, makeAgent, told } from './agent-harness.ts'
import type { AgentHarness } from './agent-harness.ts'
import { waitFor } from './helpers.ts'
import { hears } from './tool-harness.ts'

const it = base.extend('h', () => makeAgent())

const HEADING = '[Changed in your memory, manuals and base methods]'

/**
 * Runs a turn of the work line and returns this turn's system prompt and the changes written at its start (undefined
 * when there are none).
 */
async function workTurn(h: AgentHarness, text = 'Carry on'): Promise<{ system: string; changes: string | undefined }> {
  const n = h.llm.requests.length
  await hears(h, told(text))
  const opening = h.llm.lastUserText(n)
  return { system: h.llm.requests[n]!.system ?? '', changes: opening.split('\n\n').find((p) => p.startsWith(HEADING)) }
}

describe('the system prompt stays the same through a conversation', () => {
  it("Either line sets, changes or deletes a memory note: neither line's system prompt changes by a character, and the change is told once at the start of each line's next turn", async ({ h }) => {
    h.memory.set('storage', 'in the east')
    h.memory.set('old mine', 'mined out')
    const first = await workTurn(h)
    assert.match(first.system, /- storage \(.*\): in the east/)
    assert.equal(first.changes, undefined)

    await lineCalls(h, 'talk', 'remember', { key: 'storage', text: 'moved to the west' })
    await lineCalls(h, 'talk', 'forget', { key: 'old mine' })
    const talkSystems = new Set(h.talk.requests.map((r) => r.system))
    assert.equal(talkSystems.size, 1)

    const second = await workTurn(h)
    assert.equal(second.system, first.system)
    assert.match(second.changes ?? '', /^\[Changed in your memory, manuals and base methods\]\nMemory, new or changed:\n- storage \(\d{4}-\d\d-\d\d\): moved to the west\nMemory, deleted:\n- old mine$/)
    // Once said it isn't said again
    const third = await workTurn(h)
    assert.equal(third.system, first.system)
    assert.equal(third.changes, undefined)
  })

  it('The same for manuals and base methods', async ({ h }) => {
    const first = await workTurn(h)
    h.manuals.save({ name: 'oil-line', summary: 'how to start the oil line', body: 'Start the pump first.' })
    h.methods.set({ kind: 'part', key: 'part:plate', by: 'owner', at: 1, why: 'one ingot per plate', prefix: 'plate', way: '卷板机', from: 'ingot' })
    const second = await workTurn(h)
    assert.equal(second.system, first.system)
    assert.match(second.changes ?? '', /Manuals, new or changed:\n- oil-line.*how to start the oil line/)
    assert.match(second.changes ?? '', /Base methods, new or changed:\n.*\n- plate ← 卷板机/)
    h.manuals.remove('oil-line')
    h.methods.remove('part:plate')
    const third = await workTurn(h)
    assert.match(third.changes ?? '', /Manuals, deleted:\n- oil-line\nBase methods, no longer true:\n/)
    assert.match(third.changes ?? '', /- plate ← 卷板机/)
  })

  it("The turn that told the change didn't go through (the model failed and it isn't in the history): the turn that retries tells it again", async ({ h }) => {
    await workTurn(h)
    h.memory.set('storage', 'in the east')
    h.llm.enqueue(llmDown())
    const n = h.llm.requests.length
    h.agent.handleEvent(told('Carry on'))
    // The first try fails, and after a while it retries by itself
    await waitFor('the failed turn was retried', () => h.llm.requests.length >= n + 2)
    await h.agent.whenIdle()
    assert.equal(h.llm.requests.length, n + 2)
    for (const request of [n, n + 1]) assert.match(h.llm.lastUserText(request), /Changed in your memory, manuals and base methods\]\nMemory, new or changed:\n- storage /)
    assert.equal(h.history.get().turns.length, 2)
    assert.equal((await workTurn(h)).changes, undefined)
  })

  it("The history was replaced as a whole (compacted, cleared) or the owner changed the settings: the system prompt is written anew as things are now, and the changes aren't told separately", async ({ h }) => {
    await workTurn(h)
    h.memory.set('storage', 'in the east')
    h.history.clear()
    const cleared = await workTurn(h)
    assert.match(cleared.system, /- storage \(.*\): in the east/)
    assert.equal(cleared.changes, undefined)
    h.memory.set('storage', 'in the west')
    h.settings.owners = ['Steve']
    const renamed = await workTurn(h)
    assert.match(renamed.system, /- storage \(.*\): in the west/)
    assert.equal(renamed.changes, undefined)
  })

  it('Changes are written before the state: when old state is removed later they are still there', async ({ h }) => {
    await workTurn(h)
    h.memory.set('storage', 'in the east')
    await workTurn(h)
    const { turns, dropped } = dropOldStates(h.history.get().turns, 0)
    assert.equal(dropped, 2)
    const text = JSON.stringify(turns[1]!.messages)
    assert.ok(text.includes(HEADING) && text.includes('in the east'))
    assert.equal(text.includes('Real time:'), false)
  })

  it('Turn snapshots omit nominal defaults, diff inventory/armor/settings across turns (without thrashing on hotbar swaps), and re-anchor inventory every 12 turns', async ({ h }) => {
    const cobble = { id: 'minecraft:cobblestone', meta: 0, slot: 0, count: 16, name: 'Cobblestone' }
    const pick = { id: 'TConstruct:pickaxe', meta: 0, slot: 1, count: 1, name: 'Steel Pickaxe', durability: 0.85, wearUsed: 150, wearMax: 1000, rawDamage: 15, maxDamage: 100 }
    let held: object = cobble
    let bootsDurability = 0.95
    h.game.handlers['bot.status'] = () => ({
      name: 'Alu',
      online: true,
      dim: 0,
      block: { x: 10, y: 64, z: -4 },
      health: 20,
      maxHealth: 20,
      food: 20,
      walkSpeed: 1,
      effects: [],
      held,
      freeSlots: 34,
      inventory: [cobble, pick],
      armor: [
        { id: 'minecraft:iron_chestplate', meta: 0, count: 1, name: 'Iron Chestplate', durability: 0.94, rawDamage: 15, maxDamage: 240 },
        { id: 'ProjRed|Exploration:rubyboots', meta: 0, count: 1, name: 'Ruby Boots', durability: bootsDurability, rawDamage: 10, maxDamage: 208 },
      ],
      settings: { invulnerable: true, hunger: false, defends: true },
    })
    h.game.handlers['server.info'] = () => ({ dayTime: 3000, isDay: true, raining: false, players: [{ name: 'Steve', dim: 0, pos: { x: 12, y: 64, z: 3 }, isBot: false }] })

    const stateOf = (turnIdx: number) => h.llm.lastUserText(turnIdx).split('[Current state]\n')[1] ?? ''

    // Turn 1: shows baseline inventory, healthy armor without %/raw-damage noise, settings once, omits Effects: none / locked vitals
    await hears(h, {
      type: 'told',
      time: Date.now(),
      text: 'Check the pipe',
      reports: 'questions',
      said: [{ type: 'chat', time: Date.now(), player: 'Steve', message: 'Alu check this', isBot: false, speaker: { dim: 0, block: { x: 12, y: 64, z: 3 } } }],
    })
    const t1 = stateOf(0)
    assert.doesNotMatch(t1, /Effects:|health 20\/20|food 20|raw damage|Players online:/)
    assert.match(t1, /Holding \(in inventory\): 16× minecraft:cobblestone "Cobblestone"/)
    assert.match(t1, /Tools: 1× TConstruct:pickaxe "Steel Pickaxe" \(85% durability\) \[wear 150\/1000\]/)
    assert.match(t1, /Inventory \(34 of 36 slots free\): 16× minecraft:cobblestone "Cobblestone"/)
    assert.match(t1, /Armor: 1× minecraft:iron_chestplate "Iron Chestplate", 1× ProjRed\|Exploration:rubyboots "Ruby Boots"/)
    assert.match(t1, /Settings: invulnerable=true, hunger=false, defends=true/)

    // Turn 2: swapping hotbar held item to pickaxe + minor 1% armor scratch does NOT re-dump Inventory, Armor or Settings
    held = pick
    bootsDurability = 0.94
    await workTurn(h)
    const t2 = stateOf(1)
    assert.match(t2, /Holding \(in tools\): 1× TConstruct:pickaxe "Steel Pickaxe"/)
    assert.doesNotMatch(t2, /^Inventory |^Armor:|^Settings:/m)

    // Runs through turn 12 without re-emitting Inventory; turn 13 re-anchors Inventory automatically
    for (let i = 3; i <= 12; i++) {
      await workTurn(h)
      assert.doesNotMatch(stateOf(i - 1), /^Inventory /m)
    }
    await workTurn(h)
    assert.match(stateOf(12), /^Inventory \(34 of 36 slots free\):/m)

    // Crossing <20% armor durability immediately re-emits Armor with the low durability figure
    bootsDurability = 0.16
    await workTurn(h)
    assert.match(stateOf(13), /^Armor: .*Ruby Boots" \(16% durability\)/m)
  })
})
