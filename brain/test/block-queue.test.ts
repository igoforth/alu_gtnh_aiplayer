// Block turns (queue in the mod), process_items override, and status polling / waking the work line from a routine.

import assert from 'node:assert/strict'
import { describe, it, onTestFinished } from 'vitest'
import { BridgeClient } from '../src/bridge/client.ts'
import { BridgeApi } from '../src/bridge/api.ts'
import { DesignWorkspace } from '../src/design/index.ts'
import { ALL_TOOLS, runTool } from '../src/tools/index.ts'
import { screenTurns } from '../src/tools/screen.ts'
import { makeAgent, modelCalls, relays, reply, told } from './agent-harness.ts'
import { sleep, tmpDir, waitFor } from './helpers.ts'
import { MockBridge } from './mock-bridge.ts'
import { fails, ok, toolContext, without } from './tool-harness.ts'

const GT = 'gregtech:gt.metaitem.01'
const LATHE = { x: 16, y: 64, z: -4 }
const CHEST = { x: 12, y: 64, z: -4 }

async function withMockBridge() {
  const bridge = new MockBridge({ autoFinishMs: 10, bots: ['Alu'] })
  await bridge.start()
  const client = new BridgeClient({
    address: () => ({ host: '127.0.0.1', port: bridge.port }),
    token: () => bridge.token,
    clientName: 'brain/test',
    requestTimeoutMs: 2000,
    reconnectMinMs: 20,
    reconnectMaxMs: 100,
  })
  client.start()
  await waitFor('bridge connected', () => client.isConnected())
  onTestFinished(async () => {
    client.stop()
    await bridge.stop()
  })
  const tmp = tmpDir()
  const api = new BridgeApi(client)
  const ctx = toolContext(api as never, tmp.dir, { bridge: api })
  const run = (name: string, input: Record<string, unknown> = {}) => runTool(ALL_TOOLS, ctx, name, input)
  return { bridge, client, api, ctx, run, tmp }
}

describe('block queue and failIfBusy (Part A)', () => {
  it('shared failIfBusy option passes through on block tasks and is omitted when false', async () => {
    const h = makeAgent()
    await ok(modelCalls(h, 'deposit_items', { container: CHEST, failIfBusy: true }))
    assert.equal((h.game.callsOf('task.start').at(-1)?.task as Record<string, unknown>).failIfBusy, true)
    await ok(modelCalls(h, 'deposit_items', { container: CHEST, failIfBusy: false }))
    assert.equal('failIfBusy' in ((h.game.callsOf('task.start').at(-1)?.task as Record<string, unknown>) ?? {}), false)
    await ok(modelCalls(h, 'flatten_area', { x1: 0, z1: 0, x2: 2, z2: 2, y: 64, failIfBusy: true }))
    assert.equal((h.game.callsOf('task.start').at(-1)?.task as Record<string, unknown>).failIfBusy, true)
    await ok(modelCalls(h, 'flatten_area', { x1: 0, z1: 0, x2: 2, z2: 2, y: 64, failIfBusy: false }))
    assert.equal('failIfBusy' in ((h.game.callsOf('task.start').at(-1)?.task as Record<string, unknown>) ?? {}), false)
    await ok(modelCalls(h, 'craft_item', { id: 'minecraft:stick', failIfBusy: true }))
    assert.equal((h.game.callsOf('task.start').at(-1)?.task as Record<string, unknown>).failIfBusy, true)
    await ok(modelCalls(h, 'order_items', { at: { x: 1, y: 64, z: 1 }, query: 'minecraft:iron_ingot', count: 4, failIfBusy: true }))
    assert.equal((h.game.callsOf('task.start').at(-1)?.task as Record<string, unknown>).failIfBusy, true)
  })

  it('a task waits for its turn behind another bot or a human player, and failIfBusy fails at once with who holds it', async () => {
    const { bridge, api, run } = await withMockBridge()
    bridge.hold(CHEST, { bot: 'Beta', how: 'task', ticks: 200 }, { waiting: [{ bot: 'Gamma', ticks: 40 }] })

    // failIfBusy: true fails immediately with block_busy and names holder + ahead
    await ok(run('deposit_items', { container: CHEST, failIfBusy: true }))
    await waitFor('deposit failed block_busy', async () => {
      const list = await api.taskList('Alu')
      return (list.recent ?? []).some((t) => t.state === 'failed' && t.error?.code === 'block_busy')
    })
    const failedStatus = await ok(run('task_status'))
    assert.match(failedStatus, /block_busy:.*held by Beta.*ahead in line: Gamma/)

    // Default: waits in line, reporting its place; releasing lets it complete
    await ok(run('deposit_items', { container: CHEST }))
    await waitFor('deposit waiting', async () => {
      const list = await api.taskList('Alu')
      return list.active?.progress?.turn?.place === 2
    })
    const waitingStatus = await ok(run('task_status'))
    assert.match(waitingStatus, /waiting for a turn at \(12, 64, -4\).*place 2 in line/)
    assert.match(waitingStatus, /You hear by yourself when it ends/)

    bridge.release(CHEST)
    await waitFor('deposit completed after release', async () => {
      const list = await api.taskList('Alu')
      return !list.active && (list.recent ?? []).some((t) => t.type === 'deposit' && t.state === 'done')
    })

    // Queued tasks stop on failure: when task 1 fails while task 2 is queued behind it, task 2 is canceled instead of running
    bridge.hold(CHEST, { bot: 'Beta', how: 'task', ticks: 200 })
    await ok(run('deposit_items', { container: CHEST }))
    await ok(run('go_to', { x: 10, y: 64, z: 0, queue: true }))
    const beforeFail = await api.taskList('Alu')
    assert.equal(beforeFail.active?.type, 'deposit')
    assert.equal(beforeFail.queue?.length, 1)
    bridge.finishTask('Alu', { state: 'failed', error: { code: 'stuck', message: 'blocked on the way' } })
    const afterFail = await api.taskList('Alu')
    assert.equal(afterFail.active, null)
    assert.equal(afterFail.queue?.length, 0)
    assert.equal(afterFail.recent?.[0]?.type, 'goto')
    assert.equal(afterFail.recent?.[0]?.state, 'canceled')
    assert.equal(afterFail.recent?.[1]?.type, 'deposit')
    assert.equal(afterFail.recent?.[1]?.state, 'failed')
    bridge.release(CHEST)
  })

  it('open_screen and use_control with "at" wait in line, fail with failIfBusy, time out cleanly, and note lapsed products', async () => {
    const { bridge, run } = await withMockBridge()
    bridge.devices.push({ ...CHEST, id: 'minecraft:chest', name: 'Chest', slots: [{ kind: 'in' }], recipes: [] })
    const saved = { ...screenTurns }
    onTestFinished(() => {
      Object.assign(screenTurns, saved)
    })
    screenTurns.waitMs = 80
    screenTurns.sliceMs = 20

    bridge.hold(CHEST, { player: 'Steve', how: 'screen', ticks: 100 })
    await fails(run('open_screen', { at: CHEST, failIfBusy: true }), /Not opened:.*held by the player Steve/, /without failIfBusy this waits for yours/)
    await fails(run('open_screen', { at: CHEST }), /Not opened:.*still not your turn at \(12,64,-4\).*IN USE by the player Steve/, /You have left the line/)

    // Releasing during the wait opens the screen, and a lapsed claim's products are called out
    screenTurns.waitMs = 500
    bridge.hold(CHEST, { bot: 'Beta', how: 'screen', ticks: 60 }, { lapsed: { bot: 'Gamma', ticks: 2400 } })
    setTimeout(() => bridge.release(CHEST), 40)
    await ok(run('open_screen', { at: CHEST }), /Screen .* is open/)
    await ok(run('close_screen'))

    // Lapsed products on a free block still show when opened
    bridge.hold(CHEST, { bot: 'Alu', how: 'batch', ticks: 20 }, { lapsed: { bot: 'Gamma', ticks: 2400 } })
    await ok(run('open_screen', { at: CHEST }), /includes products of Gamma, whose claim lapsed/)
    await ok(run('close_screen'))

    // Walking slices: open_screen keeps polling while the body walks, opens on arrival, and reports unreachable / timeout
    const h = makeAgent()
    let stepsLeft = 2
    h.game.handlers['screen.open'] = async (p) => {
      if (stepsLeft > 0) {
        stepsLeft--
        await sleep(15)
        return { open: false, walking: { x: Number(p.x), y: Number(p.y), z: Number(p.z) } }
      }
      return { open: true, screen: 'Chest', slotCount: 27, slots: [] }
    }
    await ok(modelCalls(h, 'open_screen', { at: CHEST }), /Screen "Chest" is open/)
    assert.equal(h.game.callsOf('screen.open').length, 3)

    stepsLeft = 100
    screenTurns.waitMs = 50
    screenTurns.sliceMs = 15
    await fails(modelCalls(h, 'open_screen', { at: CHEST }), /Not opened: could not reach \(12,64,-4\) within/)

    h.game.refuse('screen.open', 'unreachable', "cannot get to where the block's screen can be opened: closed iron door (dig=false)")
    await fails(modelCalls(h, 'open_screen', { at: CHEST }), /Not opened: could not walk there \(.*closed iron door/)
  })

  it('find_machines, list_containers, and inspect_block show who holds a block (using "you" for self), who waits, and what feeds it', async () => {
    const { bridge, run } = await withMockBridge()
    const lathe = bridge.machines[0]!
    lathe.feeds = [{ cover: true, face: 'front', id: `${GT}/32630`, name: 'Conveyor Module (LV)', setting: 'export, allow input' }]
    bridge.hold(LATHE, { bot: 'Alu', how: 'batch', ticks: 120 }, { waiting: [{ bot: 'Beta', ticks: 20 }], players: ['Steve'] })
    bridge.hold(CHEST, { bot: 'Alu', how: 'screen', ticks: 40 })

    await ok(
      run('find_machines', { radius: 32 }),
      /IN USE by you \(a batch left inside, until its products are out, 6 s\)/,
      /Steve \(a player\) also has its screen open/,
      /waiting for it, next first: Beta/,
    )
    await ok(
      run('inspect_block', LATHE),
      /FED BY ITSELF: the cover Conveyor Module \(LV\) on the front face \(set to: export, allow input\)/,
      /IN USE by you \(a batch left inside, until its products are out, 6 s\)/,
    )
    await ok(run('list_containers', { radius: 16 }), /IN USE by you \(its screen is open, 2 s\)/)
  })
})

describe('process_items override and busy machines (Part B)', () => {
  it('fails immediately when fed by a pipe/cover without override, loads and reports what was busy with override, and never jumps the line', async () => {
    const { bridge, api, run } = await withMockBridge()
    const lathe = bridge.machines[0]!
    lathe.feeds = [{ cover: true, face: 'front', id: `${GT}/32630`, name: 'Conveyor Module (LV)', setting: 'export, allow input' }]
    const ingot = `${GT}/11305`
    const bot = bridge.bots.get('Alu')!
    bot.inventory.push({ slot: 20, id: GT, meta: 11305, count: 16, name: 'Steel Ingot' })

    // Fed machine: fails at once even without failIfBusy
    await ok(run('process_items', { machine: LATHE, inputs: [{ id: ingot, count: 2 }] }))
    await waitFor('fed machine_busy', async () => (await api.taskList('Alu')).recent?.some((t) => t.error?.code === 'machine_busy') === true)
    await ok(run('task_status'), /machine_busy:.*Conveyor Module \(LV\) on the front face \(export, allow input\)/, /override: true loads it as it is/)

    // override: true never jumps the line when another bot holds the block
    bridge.hold(LATHE, { bot: 'Beta', how: 'task', ticks: 40 })
    await ok(run('process_items', { machine: LATHE, inputs: [{ id: ingot, count: 2 }], override: true, failIfBusy: true }))
    await waitFor('override blocked by line', async () => (await api.taskList('Alu')).recent?.some((t) => t.error?.code === 'block_busy') === true)
    bridge.release(LATHE)

    // override: true loads once it is this bot's turn and reports what it was busy with
    await ok(run('process_items', { machine: LATHE, inputs: [{ id: ingot, count: 2 }], override: true }))
    await waitFor('override process done', async () => (await api.taskList('Alu')).recent?.some((t) => t.type === 'process' && t.state === 'done') === true)
    await ok(
      run('task_status'),
      /Loaded with override although the machine was busy with something else: something feeds it by itself: Conveyor Module \(LV\) on the front face \(export, allow input\)/,
      /The machine stays yours until its products are out/,
    )

    // With no feed, a machine running another recipe waits by default and fails at once with failIfBusy
    lathe.feeds = []
    lathe.runningOther = true
    bridge.release(LATHE)
    await ok(run('process_items', { machine: LATHE, inputs: [{ id: ingot, count: 2 }], failIfBusy: true }))
    await waitFor('runningOther failIfBusy', async () => (await api.taskList('Alu')).recent?.filter((t) => t.error?.code === 'machine_busy').length === 2)

    await ok(run('process_items', { machine: LATHE, inputs: [{ id: ingot, count: 2 }] }))
    await waitFor('waiting for idle', async () => (await api.taskList('Alu')).active?.progress?.phase === 'waiting for the machine to be idle and empty')
    lathe.runningOther = false
    bridge.recheck()
    await waitFor('resumed after idle', async () => {
      const list = await api.taskList('Alu')
      return !list.active && (list.recent ?? []).filter((t) => t.type === 'process' && t.state === 'done').length === 2
    })
  })
})

describe('status polling and routine waking its own work line (Part C)', () => {
  it('work line Current state shows its running routine (duration, deadline, current wait, last 5 log lines); routine_status and task_status state when news arrives by itself', async () => {
    const tmp = tmpDir()
    const h = makeAgent({ dir: tmp.dir, design: new DesignWorkspace({ dataDir: tmp.dir }) })

    // task_status when idle has no self-wake note; when active it does
    await ok(modelCalls(h, 'task_status'), /Running: nothing/, without(/You hear by yourself/))
    h.game.handlers['task.list'] = () => ({ active: { id: 't9', type: 'process', state: 'running' }, queue: [], recent: [] })
    await ok(modelCalls(h, 'task_status'), /Running: t9 process \[running\]/, /You hear by yourself when it ends/)
    delete h.game.handlers['task.list']

    // Start a routine that logs 6 lines and waits 10 s
    const code = `
      for (let i = 1; i <= 6; i++) log("step " + i)
      await wait(10)
      return "done"
    `
    await ok(modelCalls(h, 'start_routine', { name: 'Watch kilns', code, minutes: 5 }))
    await waitFor('routine waiting', () => h.agent.status().routine?.current?.tool === 'wait')

    // routine_status says when news arrives by itself and names the deadline time
    await ok(
      modelCalls(h, 'routine_status'),
      /Routine r1 \("Watch kilns"\) is running/,
      /Now waiting for: wait 10 s/,
      /You hear by yourself when it ends \(or when it calls report with to: "work"\), at the latest at \d\d:\d\d:\d\d when its 5-minute time limit runs out/,
    )

    // Wake the work line while the routine is running and inspect [Current state]
    h.llm.enqueue(reply('Noted'))
    const state = await h.workSees(told('Check in'))
    assert.match(state, /Your routine r1 \(Watch kilns\) is running \(0 tool calls, 0 tasks, .* until \d\d:\d\d:\d\d at the latest, and its outcome and log wake you when it ends\):/)
    assert.match(state, /Now waiting for: wait 10 s \(\d+ s\)\./)
    assert.match(state, /Last log lines:\n {4}step 2\n {4}step 3\n {4}step 4\n {4}step 5\n {4}step 6/)
    assert.doesNotMatch(state, / {4}step 1\n/)

    await ok(modelCalls(h, 'stop_routine'))
    await waitFor('routine stopped', () => h.agent.status().routine?.status === 'stopped')
    await h.agent.whenIdle()

    // Once ended, [Current state] no longer shows it as running
    h.llm.enqueue(reply('All clear'))
    const afterStop = await h.workSees(told('Any routine?'))
    assert.doesNotMatch(afterStop, /Your routine r1 \(Watch kilns\) is running/)
  })

  it('a running routine wakes its own work line with report { to: "work" } while keeping running, logged as a relay; direct work-line calls or question: true are refused', async () => {
    const tmp = tmpDir()
    const h = makeAgent({ dir: tmp.dir, design: new DesignWorkspace({ dataDir: tmp.dir }) })

    // Direct work-line call to report { to: "work" } is refused
    await fails(modelCalls(h, 'report', { to: 'work', text: 'hello' }), /for a running routine to wake its own work line/)

    // Routine calls report { to: "work", question: true } (refused), then report { to: "work", text } (succeeds and keeps running)
    const code = `
      log("checking kilns")
      const bad = await tool("report", { to: "work", text: "hi", question: true })
      log("bad=" + bad.ok)
      const r = await tool("report", { to: "work", text: "Kiln 2 finished and needs coal" })
      log("sent=" + r.ok + ":" + r.text)
      await wait(10)
      return "still going"
    `
    const before = h.llm.requests.length
    await ok(modelCalls(h, 'start_routine', { name: 'Kiln watch', code, minutes: 5 }))
    const afterStart = h.llm.requests.length
    assert.ok(afterStart > before)
    h.llm.enqueue(reply('Will refuel kiln 2 after stopping'))

    await waitFor('work line woken by routine report', () => h.llm.requests.length > afterStart)
    await h.agent.whenIdle()
    // Routine is still running after waking its work line
    assert.equal(h.agent.status().routine?.status, 'running')
    // The work line received the message plus the routine's snapshot/log (modeled on routineEnded)
    const woken = h.llm.lastUserText(h.llm.requests.length - 1)
    assert.match(woken, /Your running routine sent you a message \(it is still running; call stop_routine before starting a task yourself\):\nKiln 2 finished and needs coal\nRoutine r1 \("Kiln watch"\) is running/)
    assert.match(woken, /bad=false/)
    // Logged as a relay from routine to work (not sent to talk)
    const found = relays(h, 'report').filter((e) => e.relay?.from === 'routine' && e.relay?.to === 'work')
    assert.equal(found.length, 1)
    assert.match(found[0]!.text, /^Routine r1 \(Kiln watch\) → work line: Kiln 2 finished and needs coal$/)
    assert.equal(h.talk.requests.length, 0)

    await ok(modelCalls(h, 'stop_routine'))
    await sleep(30)
    await h.agent.whenIdle()
  })
})
