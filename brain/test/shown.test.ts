// The system prompt stays fixed through a conversation (agent/shown.ts): when memory, manuals or base methods change,
// the prompt cache must stay valid, and the changes are written at the start of the next turn.

import assert from 'node:assert/strict'
import { describe, it as base } from 'vitest'
import { dropOldStates } from '../src/agent/compaction.ts'
import { chat, lineCalls, llmDown, makeAgent, reply, taskEnded, told } from './agent-harness.ts'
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

  it('Turn snapshots omit nominal defaults, diff tools/inventory/armor/settings/manuals across turns without re-anchoring, and separate talk vs work state', async ({ h }) => {
    const cobble = { id: 'minecraft:cobblestone', meta: 0, slot: 0, count: 16, name: 'Cobblestone' }
    let pickDurability = 0.85
    const makePick = () => ({ id: 'TConstruct:pickaxe', meta: 0, slot: 1, count: 1, name: 'Steel Pickaxe', durability: pickDurability, wearUsed: Math.round((1 - pickDurability) * 1000), wearMax: 1000, rawDamage: 15, maxDamage: 100 })
    let held: object = cobble
    let bootsDurability = 0.95
    let effects: { name: string; level: number; seconds: number }[] = []
    let onGround = true
    let aboveGround: number | undefined
    let activeTask: { id: string; type: string; state: string } | undefined
    h.game.handlers['bot.status'] = () => ({
      name: 'Alu',
      online: true,
      dim: 0,
      block: { x: 10, y: 64, z: -4 },
      onGround,
      ...(aboveGround !== undefined ? { aboveGround, motion: { x: -0.15, y: -0.08, z: 0 } } : {}),
      health: 20,
      maxHealth: 20,
      food: 20,
      walkSpeed: 1,
      effects,
      held,
      freeSlots: 34,
      inventory: [cobble, makePick()],
      armor: [
        { id: 'minecraft:iron_chestplate', meta: 0, count: 1, name: 'Iron Chestplate', durability: 0.94, rawDamage: 15, maxDamage: 240 },
        { id: 'ProjRed|Exploration:rubyboots', meta: 0, count: 1, name: 'Ruby Boots', durability: bootsDurability, rawDamage: 10, maxDamage: 208 },
      ],
      ...(activeTask ? { task: activeTask } : {}),
      settings: { invulnerable: true, hunger: false, defends: true },
    })
    h.game.handlers['server.info'] = () => ({
      dayTime: 3000,
      isDay: true,
      raining: false,
      players: [
        { name: 'Steve', dim: 0, pos: { x: 12, y: 64, z: 3 }, isBot: false },
        { name: 'Ford', dim: 0, pos: { x: 15, y: 64, z: -2 }, isBot: true },
        { name: 'FarAway', dim: 0, pos: { x: 200, y: 64, z: 200 }, isBot: false },
      ],
    })

    const stateOf = (turnIdx: number) => h.llm.lastUserText(turnIdx).split('[Current state]\n')[1] ?? ''

    // Turn 1 (work): shows baseline tools (without [wear]/[raw damage] in compact mode), inventory, armor, settings,
    // manuals, and only nearby unomitted players
    await hears(h, {
      type: 'told',
      time: Date.now(),
      text: 'Check the pipe',
      reports: 'questions',
      said: [{ type: 'chat', time: Date.now(), player: 'Steve', message: 'Alu check this', isBot: false, speaker: { dim: 0, block: { x: 12, y: 64, z: 3 } } }],
    })
    const t1 = stateOf(0)
    assert.doesNotMatch(t1, /Effects:|health 20\/20|food 20|raw damage|\[wear |Players online:|FarAway|Steve/)
    assert.match(t1, /Holding \(in inventory\): 16× minecraft:cobblestone "Cobblestone"/)
    assert.match(t1, /^Tools: 1× TConstruct:pickaxe "Steel Pickaxe" \(85% durability\)$/m)
    assert.match(t1, /Inventory \(34 of 36 slots free\): 16× minecraft:cobblestone "Cobblestone"/)
    assert.match(t1, /Armor: 1× minecraft:iron_chestplate "Iron Chestplate", 1× ProjRed\|Exploration:rubyboots "Ruby Boots"/)
    assert.match(t1, /Settings: invulnerable=true, hunger=false, defends=true/)
    assert.match(t1, /^Players nearby: Ford \(bot\) at \(15,64,-2\)$/m)
    assert.match(t1, /^Manuals in this conversation: none;/m)

    // Turn 2 (work): swapping hotbar held item + minor 1% armor scratch does NOT re-dump Tools, Inventory, Armor,
    // Settings, or unchanged Manuals; nor does Inventory re-anchor after 12+ turns
    held = makePick()
    bootsDurability = 0.94
    for (let i = 2; i <= 14; i++) {
      await workTurn(h)
      const ti = stateOf(i - 1)
      assert.match(ti, /Holding \(in tools\): 1× TConstruct:pickaxe "Steel Pickaxe" \(85% durability\)/)
      assert.doesNotMatch(ti, /^Tools:|^Inventory |^Armor:|^Settings:|^Manuals in this conversation:/m)
    }

    // Tool wear and <20% armor durability each immediately re-emit their own section
    pickDurability = 0.72
    bootsDurability = 0.16
    await workTurn(h)
    assert.match(stateOf(14), /^Tools: 1× TConstruct:pickaxe "Steel Pickaxe" \(72% durability\)$/m)
    assert.match(stateOf(14), /^Armor: .*Ruby Boots" \(16% durability\)/m)

    // Talk line omits Tools, Holding, Current task, benign food buffs, and sub-1.5m step air, while keeping Players
    // online and harmful effects
    effects = [{ name: 'Well Fed', level: 1, seconds: 18 }]
    onGround = false
    aboveGround = 0.17
    activeTask = { id: 't9', type: 'goto', state: 'running' }
    await hears(h, chat('Ford', 'Alu ready'))
    const talk1 = h.talk.lastUserText(0).split('[Current state]\n')[1] ?? ''
    assert.doesNotMatch(talk1, /^Tools:|^Holding|^Current task:|^Effects:|in the air/m)
    assert.match(talk1, /^Players online: .*FarAway at \(200,64,200\)/m)

    effects = [{ name: 'Well Fed', level: 1, seconds: 15 }, { name: 'Poison', level: 1, seconds: 8 }]
    await hears(h, chat('Ford', 'Alu status'))
    const talk2 = h.talk.lastUserText(1).split('[Current state]\n')[1] ?? ''
    assert.match(talk2, /^Effects: Poison \(8 s left\)$/m)
  })

  it('Suppresses background task_started echoes for tasks the work line itself started, while keeping external task_started events', async ({ h }) => {
    h.llm.enqueue(reply('', [{ name: 'go_to', input: { x: 10, y: 64, z: 10 } }]), reply('Walking over.'))
    await hears(h, told('Walk to 10 64 10'))
    h.agent.handleEvent({ type: 'task_started', time: Date.now(), task: { id: 't1', type: 'goto', state: 'running' } })
    h.agent.handleEvent({ type: 'task_started', time: Date.now(), task: { id: 't_ext', type: 'dig', state: 'running' } })
    h.llm.enqueue(reply('Arrived.'))
    await hears(h, taskEnded('t1', 'done', { result: { arrived: true } }))
    const turn2 = h.llm.lastUserText(2)
    assert.doesNotMatch(turn2, /Task t1 \(goto\) started/)
    assert.match(turn2, /Task t_ext \(dig\) started/)
  })
})
