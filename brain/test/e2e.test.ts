// End to end: mock bridge + mock model service + the real src/main.ts (as a child process).
// Acting as the owner does: read the password in the startup output → log in to the panel → configure a model → bring
// the bot online → say something in the game.
// From that chat message it goes all the way: the talk line answers and hands the job over, the work line starts a
// task, the end of the task wakes it again, and the talk line replies.
// Each line has a mock model service of its own: in the first scenario both answer by script (how the talk line
// speaks and hands over is in the script);
// the later scenarios show how the work line gets things done, and there the talk line has the one that only relays
// (Scene in brain-process.ts).

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { it as base } from 'vitest'
import { BRAIN_ROOT, Scene } from './brain-process.ts'
import { writePackdata } from './fixture-dataset.ts'
import { P, R, installMockBase, stack, writePlanFixture } from './fixture-plan.ts'
import { writeQuestFixture } from './fixture-quests.ts'
import { encodePng, makeSchematic, reachable, sleep, tmpDir } from './helpers.ts'
import { imagesInRequest, isTalkLine } from './mock-llm.ts'
import type { MockReply } from './mock-llm.ts'

/** Its brain is stopped at the end, and has to end normally. */
const it = base.extend('s', ({}, { onCleanup }) => {
  const s = new Scene()
  onCleanup(() => s.stop())
  return s
})

const SHAPED = 'codechicken.nei.recipe.ShapedRecipeHandler'
/** A small local recipe book of one crafting recipe; returns its directory. */
function writeRecipeBook(s: Scene, items: object[], recipe: object): string {
  return writePackdata(path.join(s.dir, 'packdata'), {
    items,
    handlers: [{ key: SHAPED, name: '有序合成', grid: true, machines: [] }],
    recipes: [{ h: SHAPED, ...recipe }],
  })
}

/** An item as a tool that acts takes it: the id with its meta, and how many. */
const asked = ({ id, meta = 0 }: { id: string; meta?: number }, count: number): { id: string; count: number } => ({ id: `${id}/${meta}`, count })

/** An item as a query writes it: "mod:name/meta". */
const written = ({ id, meta = 0 }: { id: string; meta?: number }): string => `${id}/${meta}`

/** How many of this item the bot carries. */
const carried = (s: Scene, { id, meta = 0 }: { id: string; meta?: number }): number => s.bridge.bots.get('Alu')!.inventory.filter((i) => i.id === id && i.meta === meta).reduce((n, i) => n + i.count, 0)

it("end to end: chat → the talk line answers and hands the job to the work line → the work line starts a task → the end of the task wakes it again → what it says goes out through the talk line (each line with its own model; midway the work line's model is switched from OpenAI-compatible to Anthropic-compatible)", async () => {
  const s = new Scene({})
  const { bridge, llm, talk } = s
  // In this scenario the talk line answers by script too: what it says and hands over is visible
  talk.fallback = () => ({ text: '' })
  // 1. A first start: no config yet
  await s.start({ configured: false })

  // 2. The startup output has the password generated at the first start, which is the one the panel takes
  assert.ok(s.brain.output().includes(`generated the panel password: ${s.config().panel.password}`), s.diag())

  // 3. The brain is already connected to the mock bridge
  assert.match(String(bridge.hellos[0]!.client), /^brain\//)

  // 4. Configure an OpenAI-compatible provider and test the connection; configure another one for the talk line and
  //    switch only the talk line to it; bring the bot online
  s.play({ text: 'pong' })
  const created = await s.ok('POST', '/providers', { kind: 'openai-chat', label: 'Mock OpenAI', baseUrl: llm.openaiBaseUrl, apiKey: 'sk-e2e-openai-key-0001', model: 'gpt-e2e' })
  const test = await s.ok('POST', '/providers/test', { id: created.provider.id, kind: 'openai-chat', label: 'Mock OpenAI', baseUrl: llm.openaiBaseUrl, apiKey: '', model: 'gpt-e2e' })
  assert.equal(test.ok, true)
  assert.equal(llm.requests[0]!.headers.authorization, 'Bearer sk-e2e-openai-key-0001')
  // Once the first provider is configured both lines use it; the talk line gets another one that answers faster
  assert.deepEqual(created.lines, { talk: { providerId: created.provider.id, modelId: created.provider.models[0].id }, work: { providerId: created.provider.id, modelId: created.provider.models[0].id }, helper: { providerId: '', modelId: '', followsTalk: true } })
  const forTalk = await s.ok('POST', '/providers', { kind: 'anthropic-messages', label: 'For talking', baseUrl: talk.anthropicBaseUrl, apiKey: 'sk-ant-e2e-talk-key-0009', model: 'claude-talk' })
  await s.ok('POST', '/models/use', { providerId: forTalk.provider.id, modelId: forTalk.provider.models[0].id, line: 'talk' })
  await s.ok('POST', '/bot/spawn', {})
  assert.equal(bridge.bots.get('Alu')?.online, true)

  // 5. Someone in the game asks it to work: in one step the talk line answers and hands the job over; the work line
  //    starts the task
  talk.enqueue({ toolCalls: [{ name: 'say', input: { text: 'OK, I will flatten it.' } }, { name: 'tell_work_line', input: { text: 'Flatten (0,0)-(15,15) to y=64 and put what is dug out into the chest at (20,64,0)' } }] }, { text: '' })
  s.play({ toolCalls: [{ name: 'flatten_area', input: { x1: 0, z1: 0, x2: 15, z2: 15, y: 64, dropoff: [{ x: 20, y: 64, z: 0 }] } }] }, { text: '' })
  bridge.chat('Steve', 'Alu flatten the area from 0,0 to 15,15 to 64')
  const startReq = await s.taskStart()
  assert.deepEqual(startReq, {
    bot: 'Alu',
    task: { type: 'flatten', x1: 0, z1: 0, x2: 15, z2: 15, y: 64, dropoff: [{ x: 20, y: 64, z: 0 }], dig: false, climb: false, maxDrop: 3 },
    mode: 'replace',
  })
  await s.until('first turns finished', () => llm.requests.length >= 3 && talk.requests.length >= 2)
  assert.deepEqual(bridge.chatLog, [{ bot: 'Alu', message: 'OK, I will flatten it.' }])
  // What the talk line sees is that chat message and the current state (with how the work line is doing); its list
  // has the tools for handing over jobs and none for flattening
  const talkTurn = talk.requests[0]!
  assert.equal(talkTurn.headers['x-api-key'], 'sk-ant-e2e-talk-key-0009')
  const talkSaw = JSON.stringify(talkTurn.body.messages.at(-1))
  assert.match(talkSaw, /Steve says: Alu flatten the area from 0,0 to 15,15 to 64/)
  assert.match(talkSaw, /Work line: idle \(it has done nothing since the brain started\)\./)
  const talkTools = (talkTurn.body.tools as { name: string }[]).map((x) => x.name)
  assert.ok(talkTools.includes('tell_work_line') && talkTools.includes('ask') && !talkTools.includes('find_recipes') && !talkTools.includes('flatten_area') && talkTools.includes('say'), talkTools.join(' '))
  // The first thing the work line sees is the job handed over (a sentence by the talk line, and the owner's original
  // words) and the current state; its list has flattening and nothing for speaking to players
  const firstTurn = llm.requests[1]!
  assert.equal(firstTurn.api, 'openai')
  const firstUser = firstTurn.body.messages.at(-1)
  assert.match(firstUser.content, /From the talk line \(it wrote this sentence\): Flatten \(0,0\)-\(15,15\) to y=64 and put what is dug out into the chest at \(20,64,0\)/)
  assert.match(firstUser.content, /Steve says: Alu flatten the area from 0,0 to 15,15 to 64/)
  assert.match(firstUser.content, /Alu: online in overworld/)
  // flatten_area is one it finds by searching: it is named in find_tools' description, and called by name all the same
  const workTools = reachable((firstTurn.body.tools as { function: { name: string; description: string } }[]).map((x) => x.function))
  assert.ok(workTools.includes('flatten_area') && workTools.includes('report') && !workTools.includes('say') && !workTools.includes('whisper') && !workTools.includes('tell_work_line'), workTools.join(' '))
  // The task is running, and the model wasn't called again
  assert.equal(bridge.bots.get('Alu')?.task?.type, 'flatten')

  // 6. While the task is running, switch the work line's model to the Anthropic-compatible one on the panel (leaving
  //    the talk line's alone)
  const second = await s.ok('POST', '/providers', { kind: 'anthropic-messages', label: 'Mock Anthropic', baseUrl: llm.anthropicBaseUrl, apiKey: 'sk-ant-e2e-key-0002', model: 'claude-e2e' })
  await s.ok('POST', '/models/use', { providerId: second.provider.id, modelId: second.provider.models[0].id, line: 'work' })

  // 7. The task ends → only the work line is woken → it reports (background only), stops and leaves a sentence → that
  //    sentence wakes the talk line, which speaks in the game
  s.play({ sees: /Task t1 \(flatten\) finished\./, thinking: { thinking: 'The task is done, tell the talk line.', signature: 'sig-e2e' }, toolCalls: [{ name: 'report', input: { text: 'Flattened: 37 cells dug, 4 filled.' } }] }, { text: 'All of it is done.' })
  talk.enqueue({ toolCalls: [{ name: 'say', input: { text: 'Flattened.' } }] }, { text: '' })
  bridge.finishTask('Alu', { result: { dug: 37, placed: 4, skipped: [] } })
  await s.until('bot reported back', () => bridge.chatLog.length >= 2)
  assert.deepEqual(bridge.chatLog[1], { bot: 'Alu', message: 'Flattened.' })
  await s.played()

  const wake = llm.requests[3]!
  assert.equal(wake.api, 'anthropic')
  assert.equal(wake.headers['x-api-key'], 'sk-ant-e2e-key-0002')
  const wakeText = JSON.stringify(wake.body.messages.at(-1))
  assert.match(wakeText, /Task t1 \(flatten\) finished\./)
  assert.match(wakeText, /\\"dug\\":37/)
  // The previous turn's tool calls and results (produced on the OpenAI side) were translated into Anthropic's format
  // and carried over
  const earlier = JSON.stringify(wake.body.messages)
  assert.match(earlier, /"type":"tool_use","id":"[^"]+","name":"flatten_area"/)
  assert.match(earlier, /"type":"tool_result"/)
  // The tool loop with thinking: the thinking block is sent back unchanged in the next request
  const followUp = llm.requests[4]!.body.messages.at(-2)
  assert.deepEqual(followUp.content[0], { type: 'thinking', thinking: 'The task is done, tell the talk line.', signature: 'sig-e2e' })
  // The talk line was woken by what the work line left when it stopped, with the report in the background; the end of
  // the task itself didn't reach it; it kept using the API of its own model throughout
  await s.until('the talk line finished', () => talk.requests.length >= 4)
  const reported = JSON.parse(JSON.stringify(talk.requests[2]!.body.messages.at(-1).content.map((b: { text?: string }) => b.text ?? '').join('\n'))) as string
  assert.match(reported, /The work line has stopped; it left this: All of it is done\./)
  assert.match(reported.split('[Recent events')[1] ?? '', /The work line reports: Flattened: 37 cells dug, 4 filled\./)
  assert.equal(talk.requests.some((r) => /Task t1 \(flatten\) finished\./.test(JSON.stringify(r.body.messages))), false)
  assert.ok(talk.requests.every((r) => r.api === 'anthropic' && r.body.model === 'claude-talk'))

  // 8. The whole course is visible on the panel (each entry with the line it belongs to), and each exchange between
  //    the lines is a relay; usage is accounted for (1 connection test + 4 of the work line + 4 of the talk line)
  type LogEntry = { kind: string; who?: string; text: string; agent?: string; relay?: { type: string; from: string; to: string; quotes?: number } }
  // The brain logs a chat message only after sending it: wait until it is logged
  await s.untilLogged('Flattened.')
  const log = (await s.ok('GET', '/log')).entries as LogEntry[]
  const seen = (kind: string, agent: string, re: RegExp) => assert.ok(log.some((e) => e.kind === kind && e.agent === agent && re.test(`${e.who ?? ''} ${e.text}`)), `log has ${kind} of ${agent} ${re}${s.diag()}`)
  seen('chat', 'talk', /Steve Alu flatten the area from 0,0 to 15,15/)
  seen('say', 'talk', /OK, I will flatten it\./)
  seen('tool_call', 'work', /flatten_area/)
  seen('tool_result', 'work', /Task t1 \(flatten\) started/)
  seen('event', 'work', /Task t1 \(flatten\) finished\./)
  seen('say', 'talk', /Flattened\./)
  assert.deepEqual(log.filter((e) => e.kind === 'relay').map((e) => [e.agent, e.relay]), [
    ['talk', { type: 'tell', from: 'talk', to: 'work', quotes: 1 }],
    ['work', { type: 'report', from: 'work', to: 'talk' }],
    ['work', { type: 'result', from: 'work', to: 'talk' }],
  ])
  const overview = await s.ok('GET', '/overview')
  assert.equal(overview.usage.today.calls, 9)
  assert.deepEqual([overview.provider.kind, overview.lineModels.talk.label], ['anthropic-messages', 'For talking'])
  assert.deepEqual([overview.agent.lastCall.ok, overview.talk.lastCall.ok], [true, true])
  assert.equal(JSON.stringify(overview).includes('sk-ant-e2e-key-0002'), false)
  assert.equal(JSON.stringify(overview).includes('sk-ant-e2e-talk-key-0009'), false)

  // 9. The game server restarts: the bot comes back by itself (that is how the mod behaves). The brain reconnects,
  //    catches up on the events after the restart and doesn't spawn it again
  const spawnsBefore = bridge.requestsOf('bot.spawn').length
  const oldEpoch = bridge.epoch
  bridge.restart()
  await s.until('brain reconnected after the server restart', () => bridge.hellos.length >= 2 && bridge.connectedClients === 1)
  assert.equal(bridge.hellos[1]!.serverEpoch, oldEpoch)
  // bot.spawned after the restart happened before the brain reconnected and arrives by being replayed
  await s.untilLogged(/You came online/)
  assert.equal(bridge.requestsOf('bot.spawn').length, spawnsBefore, 'the bot came back by itself; the brain must not spawn it again')

  // A server restart doesn't count as "taken offline": the choice on the panel is still "online"
  assert.equal((await s.ok('GET', '/bot')).bot.wantOnline, true)

  // 9b. The bot is kicked: the choice becomes "offline", and after that reconnecting (even when the server restarts)
  // doesn't bring it back until someone clicks "Go online" on the panel
  bridge.kick('Alu', 'Kicked by an operator.')
  await s.untilLogged(/Alu was taken offline \(Kicked by an operator\.\)\. It stays offline/)
  assert.equal((await s.ok('GET', '/bot')).bot.wantOnline, false)
  bridge.restart()
  await s.until('brain reconnected again', () => bridge.hellos.length >= 3 && bridge.connectedClients === 1)
  await sleep(400)
  assert.equal(bridge.bots.get('Alu')?.online, false, 'a kicked bot stays offline')
  assert.equal(bridge.requestsOf('bot.spawn').length, spawnsBefore, 'the brain does not bring a kicked bot back by itself')
  // The owner clicks "Go online" on the panel
  await s.ok('POST', '/bot/spawn', {})
  assert.equal(bridge.bots.get('Alu')?.online, true)
  assert.equal(bridge.requestsOf('bot.spawn').length, spawnsBefore + 1)
  assert.equal((await s.ok('GET', '/bot')).bot.wantOnline, true)
  await s.untilLogged(/Alu was brought online from the panel/)

  // 10. A normal exit: the data is on disk with tightened permissions
  await s.stop()
  assert.equal(fs.statSync(s.dir).mode & 0o777, 0o700)
  for (const name of ['config.json', 'history.json', 'talk-history.json', 'usage.json', 'bridge-state.json', 'agent-state.json', 'talk-state.json', 'lines-state.json', 'chat-log.json']) {
    assert.equal(fs.statSync(path.join(s.dir, name)).mode & 0o777, 0o600, name)
  }
  // Each line's history is stored separately: two turns for the work line (taking the job, the task ending) and two
  // for the talk line (the owner speaking, the work line reporting); turn numbers don't repeat
  const history = s.read('history.json')
  const talkHistory = s.read('talk-history.json')
  assert.deepEqual([history.turns.length, talkHistory.turns.length], [2, 2])
  assert.equal(new Set([...history.turns, ...talkHistory.turns].map((x: { id: number }) => x.id)).size, 4)
  assert.equal(JSON.stringify(talkHistory).includes('flatten_area'), false)
  // The chat log has what the owner said and what it said itself
  const chatLines = s.read('chat-log.json') as { kind: string; who: string; text: string }[]
  assert.deepEqual(chatLines.map((l) => [l.kind, l.who, l.text]), [['chat', 'Steve', 'Alu flatten the area from 0,0 to 15,15 to 64'], ['said', 'Alu', 'OK, I will flatten it.'], ['said', 'Alu', 'Flattened.']])
  const resume = s.read('bridge-state.json')
  assert.equal(resume.serverEpoch, bridge.epoch)
  assert.equal(resume.lastSeq, bridge.seq)
})

it('end to end: after the brain process restarts, a task that ended during the restart still wakes it', async ({ s }) => {
  const { bridge } = s
  await s.start()

  s.play({ toolCalls: [{ name: 'go_to', input: { x: 30, y: 64, z: 30 } }] }, { text: '' })
  bridge.whisper('Alu', 'Steve', 'Come to 30 64 30')
  await s.taskStart()
  await s.played()

  // Stop the brain; a task fails while it is away
  await s.stop()
  bridge.finishTask('Alu', { error: { code: 'unreachable', message: 'no path to 30,64,30' } })

  // Start again: resuming brings back the missed event, and the model is woken to deal with the failure
  s.play({ sees: /Task t1 \(goto\) failed/, text: 'I cannot get there, the way is blocked.' })
  await s.launchAgain()
  await s.until('brain told Steve', () => bridge.commandLog.length >= 1, 15_000)
  assert.deepEqual(bridge.commandLog[0], { bot: 'Alu', command: 'tell Steve I cannot get there, the way is blocked.' })
  assert.match(JSON.stringify(s.saw(2)), /Task t1 \(goto\) failed: unreachable/)
  // The second handshake has the resume position that was saved
  assert.equal(bridge.hellos[1]!.serverEpoch, bridge.epoch)
  assert.equal(typeof bridge.hellos[1]!.lastSeq, 'number')
})

it('end to end: the owner uploads a blueprint on the panel → tells it to build from it → it compares first (a library function, called in a one-line program) and then starts → when the materials run out it is woken and sees how many of each are missing', async ({ s }) => {
  const { bridge } = s
  await s.start()

  // 1. The owner logs in to the panel and uploads a blueprint on the "Blueprints" page: a 4×3×4 stone brick hut (a
  //    floor and two layers of wall) with a chest inside
  const cabin = makeSchematic({ width: 4, height: 3, length: 4 }, (x, y, z) => {
    if (x === 1 && y === 1 && z === 1) return ['minecraft:chest', 3]
    return y === 0 || x === 0 || x === 3 || z === 0 || z === 3 ? 'minecraft:stonebrick' : undefined
  })
  const notAPlan = await s.call('POST', '/blueprints', { name: 'notes.schematic', data: Buffer.from('just some text').toString('base64') })
  assert.equal(notAPlan.status, 400)
  assert.match(notAPlan.json.error.message, /not a \.schematic file/)
  const uploaded = await s.call('POST', '/blueprints', { name: 'cabin.schematic', data: cabin.toString('base64') })
  assert.equal(uploaded.status, 200, `${JSON.stringify(uploaded.json)}${s.diag()}`)
  assert.deepEqual(uploaded.json.saved, { name: 'cabin', size: { x: 4, y: 3, z: 4 }, blocks: 41 })
  assert.ok((await s.call('GET', '/blueprints')).json.blueprints.some((b: { name: string }) => b.name === 'cabin'))

  // 2. The chest has only 25 stone bricks, and the hut takes 40
  const chest = bridge.containers[0]!
  chest.items.push({ id: 'minecraft:stonebrick', meta: 0, count: 25, name: 'Stone Bricks' })
  const supply = [{ x: chest.x, y: chest.y, z: chest.z }]

  // 3. The owner asks it to build: it compares first (check_blueprint is a library function, called with a one-line
  //    program), then starts the task
  s.play(
    { toolCalls: [{ name: 'run_program', input: { code: 'return (await tool("check_blueprint", { name: "cabin", x: 30, y: 65, z: 30 })).text' } }] },
    { toolCalls: [{ name: 'build_blueprint', input: { name: 'cabin', x: 30, y: 65, z: 30, supply } }] },
    { text: '' },
  )
  bridge.whisper('Alu', 'Steve', 'Build the cabin blueprint at 30 65 30, the stone bricks are in the chest next to you')
  const startReq = await s.taskStart()
  assert.deepEqual(startReq, { bot: 'Alu', task: { type: 'blueprint', name: 'cabin', x: 30, y: 65, z: 30, supply, dig: false, climb: false, maxDrop: 3 }, mode: 'replace' })
  await s.played()
  // The comparison: 40 stone bricks needed and none carried; the chest has to be placed by a person
  const checked = JSON.stringify(s.saw(1))
  assert.match(checked, /- toPlace: 40 empty spots you can fill/)
  assert.match(checked, /- 40× minecraft:stonebrick \\"Stonebrick\\" \(you carry 0\)/)
  assert.match(checked, /- 1× minecraft:chest\/3 \\"Chest\\" \(it holds contents or settings\)/)

  // 4. Having done what it can, the task fails with no_material: it is woken, sees what is missing and tells the
  //    owner
  s.play({ sees: /Task t1 \(blueprint\) failed/, text: '15 stone bricks are missing, and you have to place the chest yourself.' })
  bridge.completeTask('Alu')
  await s.until('brain told Steve', () => bridge.commandLog.length >= 1)
  const woken = JSON.stringify(s.saw(3))
  assert.match(woken, /Task t1 \(blueprint\) failed: no_material — 15 blocks were left unplaced for want of material/)
  assert.match(woken, /missing \(left unplaced for want of material\): 15× minecraft:stonebrick/)
  assert.match(woken, /removed 0, placed 25, freeSlots \d+/)
  assert.match(woken, /now \(the world compared with the blueprint\): cells 41, done 25, toPlace 15, byHand 1, blocked 0, extra 0/)
  assert.match(woken, /byHandBlocks \(a player has to place them\): 1× minecraft:chest\/3/)
})

it('end to end: the owner gives only the goal (make a Copter Blades) → it looks up the item, the recipe and the stock, takes the materials and crafts → tells the owner when it is made', async ({ s }) => {
  const { bridge } = s
  await s.start()
  const { x, y, z } = bridge.containers[0]!
  const blades = { id: 'adventurebackpack:backpackComponent', meta: 6 }

  // 1. In one turn: find the item → look at the recipe → find stock → queue fetching and crafting. Crafting comes
  //    right after the fetch (a 3x3 recipe, with a crafting table next to it), and the end of the fetch is news to it
  s.play(
    { toolCalls: [{ name: 'find_item', input: { query: 'copter blades' } }] },
    { toolCalls: [{ name: 'find_recipes', input: { query: `${blades.id}/${blades.meta}` } }] },
    { toolCalls: [{ name: 'find_in_containers', input: { items: ['IC2:itemRecipePart/12', 'screwSteel', 'craftingToolScrewdriver'] } }] },
    {
      toolCalls: [
        {
          name: 'withdraw_items',
          input: {
            container: { x, y, z },
            items: [
              { id: 'IC2:itemRecipePart/12', count: 4 },
              { id: 'gregtech:gt.metaitem.01/27305', count: 3 },
              { id: 'gregtech:gt.metatool.01/22', count: 1 },
            ],
          },
        },
        { name: 'craft_item', input: { id: written(blades), queue: true } },
      ],
    },
    { sees: /Task t1 \(withdraw\) finished\. Result: \{"moved":8\}/, text: '' },
  )
  bridge.whisper('Alu', 'Steve', 'Make a copter blade')
  await s.played()
  assert.match(s.saw(1), /adventurebackpack:backpackComponent\/6 "Copter Blades": recipes: 1 crafting/)
  assert.match(s.saw(2), /recipe 0: gives 1, 3x3 grid/)
  assert.match(s.saw(2), /4× IC2:itemRecipePart\/12 "Shaft \(Refined Iron\)", you carry 0/)
  assert.match(s.saw(2), /3× any screwSteel \(ore name; e\.g\. gregtech:gt\.metaitem\.01\/27305 "Steel Screw"\), you carry 0/)
  assert.match(s.saw(2), /1× any craftingToolScrewdriver \(ore name; e\.g\. gregtech:gt\.metatool\.01\/22 "Screwdriver"\) \[tool: /)
  assert.match(s.saw(3), /IC2:itemRecipePart\/12: 8 in total\n {2}- \(12,64,-4\) Chest: 8/)
  assert.match(s.saw(3), /any screwSteel \(ore name\): 16 in total\n {2}- \(12,64,-4\) Chest: 16 \(16× gregtech:gt\.metaitem\.01\/27305 "Steel Screw"\)/)
  assert.deepEqual(bridge.requestsOf('task.start').map((p) => [(p.task as { type: string }).type, p.mode]), [['withdraw', 'replace'], ['craft', 'append']])
  assert.equal(bridge.bots.get('Alu')?.task?.type, 'craft')

  // 2. The crafting is done: it is woken, sees what was made and tells the owner
  s.play({ sees: /Task t2 \(craft\) finished\. Result: crafted 1× adventurebackpack:backpackComponent\/6 "Copter Blades", freeSlots \d+/, text: 'The blades are done.' })
  bridge.completeTask('Alu')
  await s.told('The blades are done')
  // In the inventory: the product is there, the shafts and screws are used up, the screwdriver is still there
  assert.deepEqual(
    [blades, { id: 'IC2:itemRecipePart', meta: 12 }, { id: 'gregtech:gt.metaitem.01', meta: 27305 }, { id: 'gregtech:gt.metatool.01', meta: 22 }].map((item) => carried(s, item)),
    [1, 0, 0, 1],
  )
})

it('end to end, in Chinese: the brain starts with a local recipe book, and the owner points at a chest and says "make a copter blade" in Chinese → it asks what he is pointing at → it finds the item by its Chinese name, sees all the ways of making it and which can be done nearby, and crafts by the number of the recipe (the brain gives the body the layout) → made', async ({ s }) => {
  const { bridge } = s
  // A small recipe book: the blade is made by hand in a 3×3 (four shafts, three "any screwSteel", one screwdriver),
  // the same recipe as on the mock server
  const GT = 'gregtech:gt.metaitem.01'
  const shaft = (g: number) => ({ id: 'IC2:itemRecipePart', meta: 12, n: 1, g })
  const screw = (g: number) => ({ ore: 'screwSteel', n: 1, g, any: [[GT, 27305]], more: 0 })
  const packdata = writeRecipeBook(s, [
    { id: 'adventurebackpack:backpackComponent', meta: 6, name: '直升机桨叶', en: 'Copter Blades' },
    { id: 'IC2:itemRecipePart', meta: 12, name: '精炼铁柄', en: 'Shaft (Refined Iron)' },
    { id: GT, meta: 27305, name: '钢螺丝', en: 'Steel Screw', ores: ['screwSteel'] },
    { id: 'gregtech:gt.metatool.01', meta: 22, name: '螺丝刀', en: 'Screwdriver', ores: ['craftingToolScrewdriver'] },
    { id: 'minecraft:chest', meta: 0, name: '箱子', en: 'Chest' },
  ], { in: [shaft(0), screw(1), shaft(2), screw(3), screw(5), shaft(6), { ore: 'craftingToolScrewdriver', n: 1, g: 7, any: [['gregtech:gt.metatool.01', 22]], more: 0 }, shaft(8)], out: [{ id: 'adventurebackpack:backpackComponent', meta: 6, n: 1 }] })
  await s.start({ language: 'zho', packdata })
  assert.match(s.brain.output(), /\[packdata\] Recipe book: 1 recipe, 1 recipe page \(indexed in /)
  const chest = bridge.containers[0]!
  const at = { x: chest.x, y: chest.y, z: chest.z }

  // 1. In one turn: ask what the owner points at → find the item → look up how it is made → fetch → craft (the last
  //    two queued)
  s.play(
    { toolCalls: [{ name: 'inspect_entity', input: { player: 'Steve' } }] },
    { toolCalls: [{ name: 'find_item', input: { query: '直升机桨叶' } }] },
    { toolCalls: [{ name: 'find_recipes', input: { query: 'adventurebackpack:backpackComponent/6' } }] },
    {
      toolCalls: [
        { name: 'withdraw_items', input: { container: at, items: [{ id: 'IC2:itemRecipePart/12', count: 4 }, { id: `${GT}/27305`, count: 3 }, { id: 'gregtech:gt.metatool.01/*', count: 1 }] } },
        { name: 'craft_item', input: { recipe: 0, queue: true } },
      ],
    },
    { sees: /任务 t1（withdraw）完成了/, text: '' },
  )
  bridge.whisper('Alu', 'Steve', '做一个直升机桨叶')
  await s.played()
  // The sentence comes with where the owner stood, in which dimension, and what he pointed at (without facing or ahead containers)
  assert.match(s.saw(0), /Steve 私聊你：做一个直升机桨叶\n {6}（Steve 站在 \(12,64,3\) 在 overworld \(dim 0\)，指着 箱子 \(12,64,-4\)［容器］）\n/)
  assert.doesNotMatch(s.saw(0), /面朝|Oak Drawers/)
  // What he pointed at: asked from the body with inspect_entity (the chest is named by its display name in the
  // item table)
  assert.deepEqual(s.saw(1).split('\n'), [
    'Steve is in overworld (dim 0) at (12,64,3), facing north.',
    'Crosshair on: 箱子 at (12,64,-4) (container), 8 blocks from them.',
    'Containers in front of them, most directly ahead first:',
    '- Oak Drawers 1x2 at (14,64,-4) (drawers), 8 blocks from them',
  ])
  // Finding the item: read from the local item table, without asking the server
  assert.equal(s.saw(2), '"直升机桨叶" matches 1 item(s), most alike first.\n- 直升机桨叶 [adventurebackpack:backpackComponent/6]: 1 recipe(s) make it; used in none')
  assert.equal(bridge.requestsOf('item.search').length + bridge.requestsOf('recipe.find').length, 0)
  // How it is made: the recipe in the recipe book, with a crafting table nearby
  assert.deepEqual(s.saw(3).split('\n').slice(0, 3), [
    "直升机桨叶 [adventurebackpack:backpackComponent/6] can be made 1 way(s), 1 recipe(s) in all. By way of making:",
    '1. 有序合成 — 1 recipe(s); at a crafting table, the nearest 2 block(s) from here; uses hand tools (may wear out or be consumed)',
    '   #0: 4× 精炼铁柄 [IC2:itemRecipePart/12] + 3× any screwSteel (e.g. 钢螺丝 [gregtech:gt.metaitem.01/27305]); needs tool any craftingToolScrewdriver (e.g. 螺丝刀 [gregtech:gt.metatool.01/22]) (may wear out or be consumed) → 1× 直升机桨叶 — needs a crafting table (3x3)',
  ])
  // The crafting task: the layout is given by the brain from the recipe book, and the server isn't left to find a
  // recipe itself
  const craft = bridge.requestsOf('task.start').map((r) => r.task as Record<string, unknown>).find((task) => task.type === 'craft')!
  const S = { id: 'IC2:itemRecipePart', meta: 12 }
  const W = { ore: 'screwSteel' }
  assert.deepEqual(craft, { type: 'craft', grid: [S, W, S, W, null, W, S, { ore: 'craftingToolScrewdriver' }, S], gives: { id: 'adventurebackpack:backpackComponent', meta: 6, count: 1 }, rounds: 1, dig: false })

  // 2. Crafting comes right after the fetch (which the mock body does at once): the message that the fetch ended
  //    follows this step's tool results, or wakes it when it comes later
  assert.equal(bridge.requestsOf('task.start').length, 2)
  await s.played()
  assert.match(s.saw(4), /需要你处理的事(?:（你做上一步的时候新到的）)?[\s\S]*任务 t1（withdraw）完成了。 结果：\{"moved":8\}/)
  assert.equal(bridge.bots.get('Alu')?.task?.type, 'craft', `the craft task is running after the withdraw${s.diag()}`)

  // 3. The crafting is done: it is woken, and things in the result have their display names
  s.play({ sees: /（craft）完成了/, text: '直升机桨叶做好了。' })
  bridge.completeTask('Alu')
  await s.told('直升机桨叶做好了', 10_000)
  const ended = s.saw(5)
  assert.match(ended, /crafted 1× adventurebackpack:backpackComponent\/6 "直升机桨叶"/)
  // There really is one more in the inventory; the shafts and screws were used, and the screwdriver is still there
  assert.deepEqual([carried(s, { id: 'adventurebackpack:backpackComponent', meta: 6 }), carried(s, { id: 'IC2:itemRecipePart', meta: 12 }), carried(s, { id: GT, meta: 27305 }), carried(s, { id: 'gregtech:gt.metatool.01', meta: 22 })], [1, 0, 0, 1])
})

it('end to end: the owner writes a manual on the panel and then asks "what comes next in the quest book" → it opens the manual first and then looks up the quest book (no local data, so the server is asked) → tells the owner which quests can be done', async ({ s }) => {
  const { bridge, llm } = s
  await s.start()

  // 1. The panel's "Manuals" page: the default manuals are all there; the owner writes a new one
  const shipped = (await s.call('GET', '/manuals')).json.manuals.map((m: { name: string }) => m.name)
  for (const name of ['blueprint', 'crafting', 'containers', 'terrain', 'travel', 'quests']) assert.ok(shipped.includes(name), `the panel shows the default manual ${name}${s.diag()}`)
  const saved = await s.call('PUT', '/manuals', { name: 'base-layout', summary: 'When you need to find the storage, machines or crafting tables in the base.', body: 'The storage is the row of chests at (12,64,-4).' })
  assert.equal(saved.status, 200, JSON.stringify(saved.json))
  // It is in the data directory
  assert.equal(fs.readFileSync(path.join(s.dir, 'manuals', 'base-layout.md'), 'utf8'), 'When you need to find the storage, machines or crafting tables in the base.\n\nThe storage is the row of chests at (12,64,-4).\n')

  // 2. The owner asks what to do next: it reads the quest book manual first, then looks up the quests available to
  //    him now, reads the details of one of them and answers
  s.play(
    { toolCalls: [{ name: 'read_manual', input: { name: 'quests' } }] },
    { toolCalls: [{ name: 'find_quests', input: { state: 'available' } }] },
    { toolCalls: [{ name: 'get_quest', input: { id: '4a' } }] },
    { text: '3 can be done, the nearest is making a copter pack and handing it in.' },
  )
  bridge.whisper('Alu', 'Steve', 'What comes next in the quest book')
  await s.until('brain told Steve', () => bridge.commandLog.length >= 1)
  await s.played()

  // The prompt has only the table of manuals: the default ones and the one the owner just wrote; the bodies weren't
  // put in
  const system = JSON.stringify(llm.requests[0]!.body.system)
  assert.match(system, /# Manuals/)
  assert.match(system, /- quests: [^\\]+/)
  assert.match(system, /- base-layout \(written by the owner\): When you need to find the storage, machines or crafting tables in the base\./)
  assert.equal(system.includes('The storage is the row of chests at (12,64,-4)'), false)
  assert.match(JSON.stringify(s.saw(0)), /Manuals in this conversation: none/)
  // What it read is the whole quest book manual
  assert.match(JSON.stringify(s.saw(1)), /Manual \\"quests\\": /)
  assert.match(JSON.stringify(s.saw(1)), /You have a local copy of the quest book's content/)
  // This brain started without local packdata (the log says so), so the quest book is asked from the server
  assert.match(s.brain.output(), /\[packdata\] No packdata \([^)]*no-packdata has no data\.sqlite\): the quest book and recipes are asked of the server/)
  // No owner list is set: the progress looked at is that of whoever just spoke with it
  assert.deepEqual(bridge.requestsOf('quest.search'), [{ state: 'available', player: 'Steve' }])
  assert.match(JSON.stringify(s.saw(2)), /3 quest\(s\) match \(state available\) for Steve:/)
  assert.match(JSON.stringify(s.saw(2)), /- 43 \\"Wired, Weird\?!\\" \[Tier 0\.5 - Steam\]: available/)
  assert.match(JSON.stringify(s.saw(2)), /- 4a \\"Take to the Skies\\" \[Tier 0\.5 - Steam\]: available/)
  assert.equal(/Basic Crafting: Motors/.test(JSON.stringify(s.saw(2))), false, 'a locked quest is not listed as available')
  assert.deepEqual(bridge.requestsOf('quest.get'), [{ id: '4a', player: 'Steve' }])
  assert.match(JSON.stringify(s.saw(3)), /Quest 4a \\"Take to the Skies\\", chapter \\"Tier 0\.5 - Steam\\"\. State for Steve: available/)
  assert.match(JSON.stringify(s.saw(3)), /- task 1: retrieval, not done, the items are kept: 1× adventurebackpack:copterPack \\"Copter Pack\\"/)
  assert.match(JSON.stringify(s.saw(3)), /- reward 1: item: 10× gregtech:gt\.metaitem\.01\/32000 \\"Copper Coin\\"/)
  assert.deepEqual(bridge.commandLog[0], { bot: 'Alu', command: 'tell Steve 3 can be done, the nearest is making a copter pack and handing it in.' })
})

it('end to end, in Chinese: the brain starts with local quest book data, and the owner asks "what comes next in the quest book" in Chinese → it looks in the local Chinese quest book and only asks the server who has completed what', async ({ s }) => {
  const { bridge } = s
  // The data is the same book as the one the mock bridge has (Steve completed 1 and 2)
  const packdata = writeQuestFixture(tmpDir().dir)
  await s.start({ language: 'zho', packdata })
  assert.match(s.brain.output(), /\[packdata\] Quest book: 12 quests, 3 chapters\./, s.diag())

  s.play(
    { toolCalls: [{ name: 'find_quests', input: { state: 'available' } }] },
    { toolCalls: [{ name: 'get_quest', input: { id: '4a' } }] },
    { text: '能做的有 6 个，比如“飞向天空”：做个直升机背包。' },
  )
  bridge.whisper('Alu', 'Steve', '任务书下一步做什么')
  await s.until('brain told Steve', () => bridge.commandLog.length >= 1)
  await s.played()

  // The 6 available ones follow from the prerequisites and from Steve having completed 1 and 2; quest and chapter
  // names are the local packdata's
  assert.match(JSON.stringify(s.saw(1)), /6 quest\(s\) match \(state available\) for Steve:/)
  assert.match(JSON.stringify(s.saw(1)), /- 43 \\"导线，奇怪？\\" \[第0\.5阶 - 蒸汽时代\] \(main\): available/)
  assert.equal(/基础制作：马达/.test(JSON.stringify(s.saw(1))), false, 'a locked quest is not listed as available')
  assert.match(JSON.stringify(s.saw(2)), /Quest 4a \\"飞向天空\\" \(Take to the Skies\), chapters \\"游历四方……\\", \\"第0\.5阶 - 蒸汽时代\\"\. State for Steve: available/)
  assert.match(JSON.stringify(s.saw(2)), /- task 1: retrieval, the items are kept: 1× adventurebackpack:copterPack \[not done\]/)
  assert.match(JSON.stringify(s.saw(2)), /直升机背包能让你在基地上空悬停/)
  // The server was asked for the progress (once for two lookups) and for how this quest looks for Steve when viewing
  // its details (whether its tasks are completed); it was never asked for chapters or searches
  assert.deepEqual(bridge.requestsOf('quest.progress'), [{ player: 'Steve' }])
  assert.deepEqual(bridge.requests.map((r) => r.method).filter((m) => /^quest\.(lines|search|get)$/.test(m)), ['quest.get'])
  assert.deepEqual(bridge.requestsOf('quest.get'), [{ id: '4a', player: 'Steve' }])
  assert.deepEqual(bridge.commandLog[0], { bot: 'Alu', command: 'tell Steve 能做的有 6 个，比如“飞向天空”：做个直升机背包。' })
})

it('end to end: the owner uploads an image on the panel and asks for pixel art → it writes a program that makes a draft and tells the owner → once the owner agrees it publishes the draft as a blueprint, compares and starts building (out of habit it calls two names directly that are no longer in the list of tools, and they work as usual)', async ({ s }) => {
  const { bridge, llm } = s
  await s.start({ config: () => ({
    providers: [{ id: 'mock', label: 'mock', kind: 'openai-chat', baseUrl: llm.openaiBaseUrl, apiKey: 'k', model: 'gpt-e2e' }],
  }) })

  // 1. On the panel's "Blueprints" page the owner uploads a small 3×3 image: a red heart (exactly the color of red
  //    wool), the rest transparent
  const R = [151, 52, 49, 255]
  const O = [0, 0, 0, 0]
  const heart = encodePng({ width: 3, height: 3, rgba: Buffer.from([R, O, R, R, R, R, O, R, O].flat()) })
  const uploaded = await s.call('POST', '/images', { name: 'heart', data: heart.toString('base64') })
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.json))

  // In this one it follows old habit and calls two names that aren't in the tool list any more: list_images (an old
  // name merged into list_designs) and
  // check_blueprint (a library function). Both run as usual with the same results as before: old notes, old routines
  // and a small model's slips don't turn into a failure.
  // 2. The owner asks it to make pixel art of it: it looks at which images there are → writes a program that makes a
  //    draft → tells the owner what it looks like and takes, and waits for his approval
  const program = [
    "const img = image('heart')",
    'const b = blueprint(img.width, img.height, 1)',
    'for (let y = 0; y < img.height; y++) {',
    '  for (let x = 0; x < img.width; x++) {',
    '    const [r, g, bl, a] = img.pixel(x, y)',
    '    if (a >= 128) b.set(x, img.height - 1 - y, 0, nearestBlock(r, g, bl))',
    '  }',
    '}',
    "b.save('heart-art')",
  ].join('\n')
  s.play(
    { toolCalls: [{ name: 'list_images', input: {} }] },
    { toolCalls: [{ name: 'run_program', input: { code: program } }] },
    { text: 'Drawn: a 3×3 red heart, 6 red wool, standing at 40 65 40. Look at the draft on the schematics page of the panel, and I will build it if you like it.' },
  )
  bridge.whisper('Alu', 'Steve', 'Make pixel art of the heart image I uploaded, standing upright')
  await s.until('brain asked Steve', () => bridge.commandLog.length >= 1)
  await s.played()
  // The prompt shows the way: design is in the table of manuals
  assert.match(JSON.stringify(llm.requests[0]!.body.messages[0]), /- design: [^\\]+/)
  // Neither name is in the tool list sent to it
  const offered = reachable((llm.requests[0]!.body.tools as { function: { name: string; description: string } }[]).map((tool) => tool.function))
  assert.deepEqual([offered.includes('list_images'), offered.includes('check_blueprint'), offered.includes('list_designs'), offered.includes('build_blueprint')], [false, false, true, true])
  assert.match(JSON.stringify(s.saw(1)), /1 image\(s\) \(name: width×height in pixels\):\\n- heart: 3×3/)
  assert.match(JSON.stringify(s.saw(2)), /Saved draft \\"heart-art\\": 3×3×1 \(x east-west × y up × z north-south\), 6 block\(s\) of 1 kind\(s\)\./)
  assert.match(JSON.stringify(s.saw(2)), /- 6× minecraft:wool\/14 \\"Red Wool\\"/)
  // The preview is the whole picture seen from the south: like the image, two points at the top and a tip at the
  // bottom
  assert.match(JSON.stringify(s.saw(2)), /z=0:\\nA\.A\\nAAA\\n\.A\./)
  // There is nothing in the game yet; the owner can see this draft on the panel
  assert.equal(bridge.requestsOf('blueprint.put').length, 0)
  assert.deepEqual((await s.call('GET', '/drafts')).json.drafts.map((d: { name: string }) => d.name), ['heart-art'])

  // 3. The owner agrees: publish as a blueprint → compare → start building
  s.play(
    { toolCalls: [{ name: 'publish_draft', input: { name: 'heart-art' } }] },
    { toolCalls: [{ name: 'check_blueprint', input: { name: 'heart-art', x: 40, y: 65, z: 40 } }] },
    { toolCalls: [{ name: 'build_blueprint', input: { name: 'heart-art', x: 40, y: 65, z: 40 } }] },
    { text: '' },
  )
  bridge.whisper('Alu', 'Steve', 'Yes, build it')
  const startReq = await s.taskStart()
  assert.deepEqual(startReq, { bot: 'Alu', task: { type: 'blueprint', name: 'heart-art', x: 40, y: 65, z: 40, dig: false, climb: false, maxDrop: 3 }, mode: 'replace' })
  await s.played()
  // The blueprint the body received is, by its own reading, that very heart
  const blueprint = bridge.blueprints.get('heart-art')
  assert.ok(blueprint && !('error' in blueprint), s.diag())
  assert.deepEqual(blueprint.size, { x: 3, y: 3, z: 1 })
  assert.deepEqual(blueprint.kinds.map((k) => `${k.id}/${k.meta}`), ['minecraft:air/0', 'minecraft:wool/14'])
  // The bottom layer (y=0) is the tip, the top layer (y=2) the two points
  assert.deepEqual([...blueprint.cells], [0, 1, 0, 1, 1, 1, 1, 0, 1])
  assert.match(JSON.stringify(s.saw(4)), /Published draft \\"heart-art\\" as blueprint \\"heart-art\\" on the server \(3×3×1, 6 blocks\)/)
  // The comparison: all 6 red wool still have to be placed
  assert.match(JSON.stringify(s.saw(5)), /- 6× minecraft:wool\/14/)
})

it('end to end: it notes something in the feedback book while working → the owner sees it on the panel with the words of that turn, the latest tool calls and the versions of both sides', async ({ s }) => {
  const { bridge, llm } = s
  await s.start({ config: () => ({
    providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'sk-e2e-anthropic-key-0002', model: 'claude-e2e' }],
  }) })

  s.play(
    { toolCalls: [{ name: 'list_containers', input: { radius: 8 } }] },
    {
      toolCalls: [
        {
          name: 'report_problem',
          input: { title: 'Cannot see which enchantment an enchanted book has', category: 'missing_tool', goal: 'Give the owner the Fortune book', problem: 'list_containers only gives the item id', wish: 'Come with an NBT summary' },
        },
      ],
    },
    { text: 'I cannot tell which one is Fortune, come and get it yourself' },
  )
  bridge.whisper('Alu', 'Steve', 'Give me the Fortune book from the chest')
  await s.until('brain told Steve', () => bridge.commandLog.length >= 1)
  await s.played()

  // The owner opens the panel: the navigation shows a 1, and the feedback book has this entry
  assert.deepEqual((await s.ok('GET', '/overview')).feedback, { unread: 1 })
  const listed = await s.ok('GET', '/feedback')
  assert.deepEqual(listed.reports.map((r: Record<string, unknown>) => [r.id, r.title, r.category, r.status]), [['f1', 'Cannot see which enchantment an enchanted book has', 'missing_tool', 'new']])
  const report = await s.ok('GET', '/feedback/view?id=f1')
  assert.deepEqual([report.goal, report.problem, report.wish], ['Give the owner the Fortune book', 'list_containers only gives the item id', 'Come with an NBT summary'])
  assert.deepEqual([report.context.bot, report.context.brainVersion, report.context.modVersion], ['Alu', '0.1.0', 'v0.1.0-mock'])
  assert.match(report.context.instruction, /Steve whispers to you: Give me the Fortune book from the chest/)
  assert.deepEqual(report.context.recentTools.map((c: { tool: string; input: string }) => [c.tool, c.input]), [['list_containers', '{"radius":8}']])
  // It is in the data directory, without the API key in it
  const saved = fs.readFileSync(path.join(s.dir, 'feedback.jsonl'), 'utf8')
  assert.match(saved, /Cannot see which enchantment an enchanted book has/)
  assert.equal(saved.includes('sk-e2e-anthropic-key-0002'), false)
})

it("end to end: each line has its own model, and the owner only switches the work line's on the panel → without a restart the work line's next turn uses the new model with its own settings, and the talk line's isn't touched; every turn in the log says which line it was and which model it used", async ({ s }) => {
  const { bridge, llm, talk } = s
  await s.start({ config: () => ({
    version: 2,
    providers: [
      {
        id: 'mock',
        label: 'Mock API',
        kind: 'openai-chat',
        baseUrl: llm.openaiBaseUrl,
        apiKey: 'sk-e2e-switch-key-0003',
        models: [
          { id: 'fast', name: 'gpt-fast', maxOutputTokens: 1111 },
          { id: 'think', name: 'gpt-think', label: 'Thinking', maxOutputTokens: 2222, extraBody: { reasoning_effort: 'high' }, options: { maxTokensField: 'max_completion_tokens' } },
        ],
      },
    ],
    activeModelId: 'fast',
  }) })

  // 1. First turn: the talk line uses its own API (the one that only relays), the work line the chosen gpt-fast with
  //    its output limit
  s.play({ text: 'Here' })
  bridge.whisper('Alu', 'Steve', 'Are you there')
  await s.played()
  assert.deepEqual([llm.requests[0]!.body.model, llm.requests[0]!.body.max_tokens, llm.requests[0]!.body.reasoning_effort], ['gpt-fast', 1111, undefined])
  await s.until('the talk line passed the answer on', () => bridge.commandLog.length >= 1)

  // 2. In the page header the owner switches the work line's model to the "thinking" one: everything that can be
  //    chosen is in the list; afterwards the overview has it for the work line, and the talk line's is unchanged
  const before = (await s.call('GET', '/overview')).json
  assert.deepEqual(before.models.map((m: { modelId: string; label: string }) => [m.modelId, m.label]), [['fast', 'gpt-fast'], ['think', 'Thinking'], ['t', 'talk-e2e']])
  assert.deepEqual([before.provider.modelId, before.lineModels.work.modelId, before.lineModels.talk.modelId], ['fast', 'fast', 't'])
  const switched = await s.call('POST', '/models/use', { providerId: 'mock', modelId: 'think', line: 'work' })
  assert.equal(switched.status, 200, JSON.stringify(switched.json))
  assert.deepEqual(switched.json.lines, { talk: { providerId: 'talk', modelId: 't' }, work: { providerId: 'mock', modelId: 'think' }, helper: { providerId: '', modelId: '', followsTalk: true } })
  const after = (await s.call('GET', '/overview')).json
  assert.deepEqual([after.provider.model, after.provider.modelLabel, after.lineModels.talk.model], ['gpt-think', 'Thinking', 'talk-e2e'])

  // 3. The brain wasn't restarted; the next turn's request uses the new model with its own settings (the name of the
  //    output limit field, the thinking parameters)
  s.play({ text: 'Yes, still here' })
  bridge.whisper('Alu', 'Steve', 'Still there?')
  await s.played()
  const second = llm.requests[1]!.body
  assert.deepEqual([second.model, second.max_completion_tokens, second.max_tokens, second.reasoning_effort], ['gpt-think', 2222, undefined, 'high'])
  assert.equal(llm.requests[1]!.headers.authorization, 'Bearer sk-e2e-switch-key-0003')

  // The talk line used its own model throughout and never sent anything to the work line's API
  await s.until('the talk line passed the second answer on', () => bridge.commandLog.length >= 2)
  assert.ok(talk.requests.length >= 4 && talk.requests.every((r) => r.body.model === 'talk-e2e'))
  assert.equal(llm.requests.length, 2)

  // 4. In the log each turn says which line it is and which model of which provider it used, and switching the model
  //    is recorded too
  const entries = (await s.call('GET', '/log')).json.entries as { kind: string; text: string; detail?: string; agent?: string }[]
  const log = entries.map((e) => e.text)
  // The entry shows the beginning of what started the turn, and its detail all of it
  const turnStart = (agent: string, re: RegExp, all: RegExp) => assert.ok(entries.some((e) => e.kind === 'turn' && e.agent === agent && re.test(e.text) && all.test(e.detail ?? '')), `${agent} ${re} ${all}\n${log.join('\n')}`)
  turnStart('talk', /^Turn \d+ started \(talk \/ talk-e2e\): Steve whispers to you: Are you there/, /Steve whispers to you: Are you there/)
  turnStart('work', /^Turn \d+ started \(Mock API \/ gpt-fast\): From the talk line: Are you there[^\n]*$/, /From the talk line \(it wrote this sentence\): Are you there/)
  turnStart('work', /^Turn \d+ started \(Mock API \/ Thinking\): From the talk line: Still there\?$/, /From the talk line \(it wrote this sentence\): Still there\?/)
  turnStart('talk', /^Turn \d+ started \(talk \/ talk-e2e\): From the work line: Yes, still here/, /The work line has stopped; it left this: Yes, still here/)
  assert.ok(log.includes("The work line's model was switched to Mock API / Thinking on the panel; it takes effect from the next turn."))

  // 5. When adding a model, the API can be asked which ones it has: with the key that is stored
  llm.modelList = [{ id: 'gpt-think' }, { id: 'gpt-fast' }, { id: 'gpt-other' }]
  const remote = await s.call('POST', '/providers/remote-models', { id: 'mock' })
  assert.deepEqual(remote.json, { ok: true, models: [{ id: 'gpt-fast' }, { id: 'gpt-other' }, { id: 'gpt-think' }] })
  assert.equal(llm.modelListRequests[0]!.headers.authorization, 'Bearer sk-e2e-switch-key-0003')
  // When the API doesn't have this feature: it explains why instead of answering 500
  llm.modelList = { status: 404, message: 'no such route' }
  const none = await s.call('POST', '/providers/remote-models', { id: 'mock' })
  assert.deepEqual([none.status, none.json.ok, none.json.error.status], [200, false, 404])
})

it("end to end: the owner tells it to look around → it asks for a sketch → a model that can see pictures really gets it (and the next turn doesn't send it again); with a model that can't, the list of tools has none for pictures, and calling one directly as before only gives text; the panel shows the pictures it saw", async ({ s }) => {
  const { bridge, llm } = s
  await s.start({ config: () => ({
    version: 2,
    providers: [
      { id: 'ant', label: 'Can see pictures', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'sk-e2e-vision-key-0004', models: [{ id: 'eyes', name: 'claude-eyes', vision: true }] },
      { id: 'oa', label: 'Text only', kind: 'openai-chat', baseUrl: llm.openaiBaseUrl, apiKey: 'sk-e2e-vision-key-0005', models: [{ id: 'text', name: 'gpt-text' }, { id: 'eyes', name: 'gpt-eyes', vision: true }] },
    ],
    activeProviderId: 'ant',
    activeModelId: 'eyes',
  }) })
  const isPng = (bytes: Buffer) => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  /** Has it look around and waits for the turn to finish; returns the requests this turn sent to the model. */
  const look = async (words: string, input: Record<string, unknown>) => {
    const before = llm.requests.length
    s.play({ toolCalls: [{ name: 'view_area', input }] }, { text: 'I see it' })
    bridge.whisper('Alu', 'Steve', words)
    await s.until(`turn "${words}" finished`, () => llm.requests.length >= before + 2)
    return llm.requests.slice(before)
  }

  // 1. Anthropic-compatible, able to see images: the body was asked for that box, and the picture was sent to the
  //    model inside tool_result (the mock service checked the image as the real API does)
  const first = await look('Look around you', { radius: 6 })
  assert.deepEqual(llm.rejected, [], s.diag())
  // The bot stands at (10, 64, -4): 6 blocks to each side, 3 layers below its feet, 8 layers up
  assert.deepEqual(bridge.requestsOf('world.blocks'), [{ x1: 4, z1: -10, x2: 16, z2: 2, y1: 61, y2: 72, dim: 0 }])
  assert.deepEqual(first.map((r) => imagesInRequest(r).length), [0, 1])
  const sent = imagesInRequest(first[1]!)[0]!
  assert.equal(sent.mediaType, 'image/png')
  assert.ok(isPng(sent.bytes) && sent.bytes.length > 1000)
  const result = first[1]!.body.messages.at(-1).content[0]
  assert.equal(result.type, 'tool_result')
  assert.match(result.content[0].text, /^Picture of x 4\.\.16, y 61\.\.72, z -10\.\.2 \(13×12×13 blocks\): iso view from the southeast corner/)
  // In the fake world y=64 is grass and below it stone, and the bot has chests and machines next to it; it is marked
  // on the picture itself
  assert.match(result.content[0].text, /- the magenta marker is you \(Alu\)/)
  // (4 cells of the grass layer are a chest, a drawer, a crafting table and a machine)
  assert.match(result.content[0].text, /- 507× minecraft:stone \(gray\)\n- 165× minecraft:grass \(green top, brown sides\)\n/)
  assert.match(result.content[0].text, /- 1× gregtech:gt\.blockmachines \([a-z ]+; colour made up, not its real colour\)/)
  assert.deepEqual(result.content[1].source.media_type, 'image/png')

  // 2. The next turn: the earlier picture isn't sent any more and has a placeholder in its place; the picture newly
  //    asked for in this turn is sent as usual
  const second = await look('And now from above', { radius: 6, view: 'top' })
  assert.deepEqual(llm.rejected, [], s.diag())
  assert.deepEqual(second.map((r) => imagesInRequest(r).length), [0, 1])
  assert.equal(JSON.stringify(second[0]!.body).includes(sent.bytes.toString('base64').slice(0, 300)), false)
  assert.match(JSON.stringify(second[0]!.body), /\[picture seen earlier, no longer attached: iso view from the southeast corner of the world at x 4\.\.16, y 61\.\.72, z -10\.\.2\]/)

  // 3. On the panel: these two results in the conversation log each have a picture, which can be fetched by its id
  //    and is the one sent to the model
  const entries = ((await s.call('GET', '/log')).json.entries as { kind: string; who?: string; pictures?: string[] }[]).filter((e) => e.kind === 'tool_result' && e.who === 'view_area')
  assert.deepEqual(entries.map((e) => e.pictures?.length), [1, 1])
  const shown = await s.fetch(`/pictures/file?id=${entries[0]!.pictures![0]}`)
  assert.equal(shown.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await shown.arrayBuffer()), sent.bytes)

  // For a model that can see images the tool list has all three picture tools
  const namesIn = (request: (typeof first)[number]): string[] => reachable((request.body.tools as { name?: string; description?: string; function?: { name: string; description: string } }[]).map((tool) => tool.function ?? { name: tool.name!, description: tool.description! }))
  assert.deepEqual(['view_area', 'view_image', 'view_draft'].map((name) => namesIn(first[0]!).includes(name)), [true, true, true])

  // 4. The work line is switched to a model that can't see images (OpenAI-compatible): view_area and view_image
  //    aren't in the tool list any more (view_draft stays, text only);
  //    calling view_area directly out of old habit still runs, gives only text, and there is no image in the request
  assert.equal((await s.call('POST', '/models/use', { line: 'work', providerId: 'oa', modelId: 'text' })).status, 200)
  const blind = await look('And now?', { radius: 6 })
  assert.deepEqual(['view_area', 'view_image', 'view_draft'].map((name) => namesIn(blind[0]!).includes(name)), [false, false, true])
  assert.deepEqual(llm.rejected, [], s.diag())
  assert.deepEqual(blind.map((r) => [r.api, imagesInRequest(r).length]), [['openai', 0], ['openai', 0]])
  const words = blind[1]!.body.messages.at(-1)
  assert.equal(words.role, 'tool')
  assert.match(words.content, /^No picture is attached: the model you are running on cannot see pictures/)
  assert.match(words.content, /\nLayer by layer, from the bottom up:\ny=61\.\.63: 169 of 169 cells filled: 169 stone\n/)

  // 5. Switched to the model of the same provider that can see images: in OpenAI's format the image is in a user
  //    message right after the tool result
  assert.equal((await s.call('POST', '/models/use', { line: 'work', providerId: 'oa', modelId: 'eyes' })).status, 200)
  const again = await look('Take another look', { radius: 6, view: 'side', from: 'south' })
  assert.deepEqual(llm.rejected, [], s.diag())
  assert.deepEqual(again.map((r) => imagesInRequest(r).length), [0, 1])
  const tail = again[1]!.body.messages.slice(-2)
  assert.deepEqual([tail[0].role, tail[1].role, tail[1].content.map((part: { type: string }) => part.type)], ['tool', 'user', ['text', 'image_url']])
  assert.match(tail[0].content, /\[The picture is in the next message\.\]$/)

  await s.stop()
  // The history on disk has no image content at all
  const history = fs.readFileSync(path.join(s.dir, 'history.json'), 'utf8')
  assert.equal(history.includes('iVBORw0KGgo'), false)
  assert.ok(history.includes('picture seen earlier, no longer attached'))
})

it('end to end: the owner points at a chest and says "move everything under 128 that the drawer controller manages into this chest" → it asks what he is pointing at, sees which chest has no pipe, writes a one-line program calling a library function for the cells under 128, and writes a routine that moves them one by one → only when the routine in the background is done is it woken → the things were really moved', async ({ s }) => {
  const { bridge, llm } = s
  // A drawer controller manages two sets of drawers (two of the four compartments have fewer than 128); two
  // compressed chests, the farther one attached to a pipe
  const CHEST = { x: 12, y: 64, z: -4 }
  const CONTROLLER = { x: 14, y: 66, z: -6 }
  bridge.containers = [
    { ...CHEST, id: 'IronChest:BlockIronChest', name: 'Compressed Chest', slots: 243, items: [] },
    { x: 6, y: 66, z: -6, id: 'IronChest:BlockIronChest', name: 'Compressed Chest', slots: 243, items: [], attached: [{ x: 6, y: 66, z: -7, name: 'Brass Item Pipe', kind: 'item pipe' }] },
    { ...CONTROLLER, id: 'StorageDrawers:controller', name: 'Drawer Controller', slots: 0, kind: 'drawer_controller', items: [] },
    {
      x: 15, y: 64, z: -6, id: 'StorageDrawers:fullDrawers2', name: 'Oak Drawers 1x2', slots: 2, kind: 'drawers',
      items: [{ id: 'minecraft:coal', meta: 0, count: 40, name: 'Coal' }, { id: 'minecraft:cobblestone', meta: 0, count: 12800, name: 'Cobblestone' }],
    },
    {
      x: 16, y: 64, z: -6, id: 'StorageDrawers:fullDrawers2', name: 'Oak Drawers 1x2', slots: 2, kind: 'drawers',
      items: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, count: 7, name: 'Steel Ingot' }, { id: 'minecraft:redstone', meta: 0, count: 128, name: 'Redstone' }],
    },
  ]
  await s.start()

  // The routine's program is the very example in the routines manual, with just the two coordinates replaced by those
  // here
  const manual = fs.readFileSync(path.join(BRAIN_ROOT, 'manuals', 'routines.en.md'), 'utf8')
  const example = /# Example: move everything under 128 in the drawers to one chest\n```js\n([\s\S]*?)```/.exec(manual)?.[1]
  assert.ok(example, 'the routines manual has the example')
  const code = example.replace(/const controller = \{[^}]*\}/, `const controller = ${JSON.stringify(CONTROLLER)}`).replace(/const chest = \{[^}]*\}/, `const chest = ${JSON.stringify(CHEST)}`)
  assert.notEqual(code, example)

  // 1. In one turn: ask what the owner points at → look at nearby containers → look at the compartments of the drawer
  //    controller with fewer than 128 → start the routine → end the turn.
  //    list_drawers is a library function and not in its tool list: following the index after run_program's
  //    description, it calls it with a one-line program
  s.play(
    { toolCalls: [{ name: 'inspect_entity', input: { player: 'Steve' } }] },
    { toolCalls: [{ name: 'list_containers', input: {} }] },
    { toolCalls: [{ name: 'run_program', input: { code: `return (await tool("list_drawers", ${JSON.stringify({ ...CONTROLLER, below: 128 })})).text` } }] },
    { toolCalls: [{ name: 'start_routine', input: { code, name: 'Sort the drawers' } }] },
    { text: '' },
  )
  // 2. The routine finishes and wakes it: it tells the owner
  s.play({ sees: /The routine you started has an outcome/, text: 'Done moving, two kinds.' })
  bridge.whisper('Alu', 'Steve', 'Move everything under 128 that the drawer controller manages into this chest')
  await s.told('Done moving, two kinds.', 20_000)

  // The message says where the owner stood and what he pointed at (without facing or nearby ahead containers)
  assert.match(s.saw(0), /Steve whispers to you: Move everything under 128 that the drawer controller manages into this chest\n {6}\(Steve standing at \(12,64,3\) in overworld \(dim 0\), pointing at Compressed Chest \(12,64,-4\) \[container\]\)\n/)
  assert.doesNotMatch(s.saw(0), /facing north|Brass Item Pipe/)
  // Asked with inspect_entity: the owner points at the near chest without a pipe; the other one has a pipe attached,
  // which the result states
  assert.deepEqual(s.saw(1).split('\n'), [
    'Steve is in overworld (dim 0) at (12,64,3), facing north.',
    'Crosshair on: Compressed Chest at (12,64,-4) (container), 8 blocks from them.',
    'Containers in front of them, most directly ahead first:',
    '- Drawer Controller at (14,66,-6) (drawer controller), 10 blocks from them',
    '- Oak Drawers 1x2 at (15,64,-6) (drawers), 10 blocks from them',
    '- Oak Drawers 1x2 at (16,64,-6) (drawers), 10 blocks from them',
    '- Compressed Chest at (6,66,-6) (container), 12 blocks from them; AUTOMATED: Brass Item Pipe at (6,66,-7) feeds or drains it',
  ])
  assert.match(s.saw(2), /\n- \(6,66,-6\) Compressed Chest \[IronChest:BlockIronChest\] 0\/243 slots used \(AUTOMATED: Brass Item Pipe at \(6,66,-7\) feeds or drains it\): empty/)
  // list_drawers isn't in the tool list it gets; it knows about the function from the library index after
  // run_program's description and from list_containers's result
  const offered = llm.requests[0]!.body.tools as { name: string; description: string }[]
  assert.equal(offered.some((tool) => tool.name === 'list_drawers'), false)
  assert.match(offered.find((tool) => tool.name === 'run_program')!.description, /\n- list_drawers \{x, y, z, below\?, page\?, limit\?\}: /)
  assert.match(s.saw(2), /\n- \(14,66,-6\) Drawer Controller \[StorageDrawers:controller\] \[drawer controller\] 4\/4 drawer slots used \(manages 2 drawer block\(s\); the library function list_drawers lists what they hold, given this position\)/)
  assert.deepEqual(s.saw(3).split('\n').slice(1), [
    'Returned: The drawer controller at (14,66,-6) manages 2 drawer block(s): 4 of 4 slots hold something. 2 slots holding fewer than 128:',
    '- (15,64,-6) slot 0: 40× Coal [minecraft:coal], room for 2008 more',
    '- (16,64,-6) slot 0: 7× Steel Ingot [gregtech:gt.metaitem.01/11305], room for 2041 more',
  ])
  assert.match(s.saw(4), /^Routine r1 \("Sort the drawers"\) started in the background\. It may run for up to 120 minutes\. Its outcome and log come to you by themselves when it ends\. /)

  // The routine did it step by step by itself, one fetched and one stored at a time. None of the four tasks woke the
  // model separately, and the model was only called for two turns in all
  assert.deepEqual(
    bridge.requestsOf('task.start').map((p) => p.task),
    [
      { type: 'withdraw', container: { x: 15, y: 64, z: -6 }, items: [{ id: 'minecraft:coal', meta: 0, count: 40 }], dig: false },
      { type: 'deposit', container: CHEST, items: [{ id: 'minecraft:coal', meta: 0 }], dig: false },
      { type: 'withdraw', container: { x: 16, y: 64, z: -6 }, items: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, count: 7 }], dig: false },
      { type: 'deposit', container: CHEST, items: [{ id: 'gregtech:gt.metaitem.01', meta: 11305 }], dig: false },
    ],
  )
  await s.played()
  const woken = s.saw(5)
  assert.match(woken, /The routine you started has an outcome/)
  assert.match(woken, /Routine r1 \("Sort the drawers"\) finished: the program finished\. 5 tool call\(s\), 4 task\(s\), \d+ s in all\.\nIt returned: Moved 2 slots\n/)
  assert.match(woken, /Its log \(last 1 line\(s\)\):\n {2}To move: 2 slots/)
  assert.equal(/Task t\d+ \((withdraw|deposit)\)/.test(s.allSeen()), false, 'no task of the routine woke the model by itself')

  // In the game: the two kinds with fewer than 128 are in the chest the owner pointed at, the two with enough are
  // still in the drawers, and nothing is left on it
  const chest = bridge.containers[0]!
  assert.deepEqual(chest.items.map((i) => [i.id, i.meta, i.count]), [['minecraft:coal', 0, 40], ['gregtech:gt.metaitem.01', 11305, 7]])
  assert.deepEqual(bridge.containers.filter((c) => c.kind === 'drawers').map((c) => c.items.map((i) => [i.id, i.count])), [[['minecraft:cobblestone', 12800]], [['minecraft:redstone', 128]]])
  assert.equal(bridge.bots.get('Alu')!.inventory.some((i) => i.id === 'minecraft:coal' || i.meta === 11305), false)
  assert.deepEqual(bridge.containers[1]!.items, [], 'the chest with a pipe attached was left alone')
})

it('end to end: the owner points at a compressed chest with 102 kinds of things and asks "what is all in there" → it looks at the containers nearby, where that line lists only the first 30 kinds and says how to see all → it looks again centered on that chest with radius 0, and gets its kinds a page at a time', async ({ s }) => {
  const { bridge } = s
  // By default the body lists only 60 kinds per container; everything takes kinds (an optional parameter of
  // world.containers in the protocol)
  const BIG = { x: 14, y: 64, z: -6 }
  const things = Array.from({ length: 102 }, (_, n) => ({ id: 'demo:thing', meta: n, count: 200 - n, name: `Thing ${n}` }))
  bridge.containers = [
    { x: 12, y: 64, z: -4, id: 'minecraft:chest', name: 'Chest', slots: 27, items: [{ id: 'minecraft:coal', meta: 0, count: 5, name: 'Coal' }] },
    { ...BIG, id: 'IronChest:BlockIronChest', name: 'Compressed Chest', slots: 243, items: things },
  ]
  await s.start()
  s.play(
    { toolCalls: [{ name: 'list_containers', input: {} }] },
    { toolCalls: [{ name: 'list_containers', input: { at: BIG, radius: 0 } }] },
    { text: '102 kinds in all, the most is Thing 0 (200).' },
  )
  bridge.whisper('Alu', 'Steve', 'What is all in that compressed chest')
  await s.told('102 kinds in all')

  // The first look around: the large chest's line stops at the 30th kind and states that there are 72 more, and the
  // end of the result says how to see everything
  const around = s.saw(1).split('\n')
  assert.match(around.find((line) => line.includes('Compressed Chest'))!, /102\/243 slots used: 200× demo:thing "Thing 0", .*, 171× demo:thing\/29 "Thing 29", … and 72 more kinds$/)
  assert.equal(around.at(-1), 'Where a line ends in "… more kinds": list_containers with "at" that container and radius 0 goes through all of it a page at a time, and "query" lists only the kinds that match (in a program, r.data.containers has every kind).')
  // The second time only this one: its first 60 kinds, how many come after, and how to go on
  const whole = s.saw(2).split('\n')
  assert.deepEqual([whole.length, whole[0]], [3, 'Within 0 blocks of (14,64,-6): 1 container(s).'])
  assert.equal(whole[1]!.split(': ')[1]!.split(', ').length, 61)
  assert.match(whole[1]!, /, … and 42 more kinds$/)
  assert.match(whole[2]!, /^Kinds 1 on, 60 a page: "page" 2 goes on, and "query" lists only the kinds/)
  // What the body was asked: around the bot for everything in each container, then around that chest with radius 0
  // for a page of its kinds; this mock body is one from before kinds were paged, so it was asked once more for all
  assert.deepEqual(bridge.requestsOf('world.containers').map((p) => [p.radius, p.kinds, p.x ?? p.bot]), [[16, 2000, 'Alu'], [0, 60, 14], [0, 2000, 14]])
})

it('end to end: the owner says "make a small backpack and put the cobblestone into it" → it crafts by hand from the local recipe book → right-clicks once to try the new bag → puts the cobblestone into the bag it carries (without walking to a chest) → tells the owner', async ({ s }) => {
  const { bridge } = s
  const RING = { id: 'gregtech:gt.metaitem.01', meta: 28305 }
  // The storage has the materials for a small backpack; the recipe on the server is 5 tanned leather + 3 woven cotton
  // + 1 steel ring
  bridge.containers[0]!.items.push(
    { id: 'Backpack:tannedLeather', meta: 0, count: 8, name: 'Tanned Leather' },
    { id: 'harvestcraft:wovencottonItem', meta: 0, count: 5, name: 'Woven Cotton' },
    { ...RING, count: 2, name: 'Steel Ring' },
  )
  bridge.recipeBook.push({
    id: 'Backpack:backpack',
    meta: 0,
    name: 'Backpack',
    crafting: [{ gives: 1, grid: '3x3', ingredients: [{ count: 5, id: 'Backpack:tannedLeather', meta: 0 }, { count: 3, id: 'harvestcraft:wovencottonItem', meta: 0 }, { count: 1, ...RING }] }],
  })
  // A small local recipe book: only this one
  const leather = (g: number) => ({ id: 'Backpack:tannedLeather', meta: 0, n: 1, g })
  const cotton = (g: number) => ({ id: 'harvestcraft:wovencottonItem', meta: 0, n: 1, g })
  const packdata = writeRecipeBook(s, [
    { id: 'Backpack:backpack', meta: 0, name: '小背包', en: 'Backpack' },
    { id: 'Backpack:tannedLeather', meta: 0, name: '鞣制皮革', en: 'Tanned Leather' },
    { id: 'harvestcraft:wovencottonItem', meta: 0, name: '织棉', en: 'Woven Cotton' },
    { ...RING, name: '钢环', en: 'Steel Ring', ores: ['ringSteel'] },
    { id: 'minecraft:cobblestone', meta: 0, name: '圆石', en: 'Cobblestone' },
  ], { in: [leather(0), cotton(1), leather(2), leather(3), { ...RING, n: 1, g: 4 }, leather(5), leather(6), cotton(7), cotton(8)], out: [{ id: 'Backpack:backpack', meta: 0, n: 1 }] })
  await s.start({ packdata })
  const chest = bridge.containers[0]!
  const at = { x: chest.x, y: chest.y, z: chest.z }
  const BAG = { id: 'Backpack:backpack', meta: 0 }

  // 1. Look up how it is made, fetch, craft (the last one queued)
  s.play(
    { toolCalls: [{ name: 'find_recipes', input: { query: 'Backpack:backpack' } }] },
    {
      toolCalls: [
        { name: 'withdraw_items', input: { container: at, items: [{ id: 'Backpack:tannedLeather', count: 5 }, { id: 'harvestcraft:wovencottonItem', count: 3 }, asked(RING, 1)] } },
        { name: 'craft_item', input: { recipe: 0, queue: true } },
      ],
    },
    { sees: /Task t1 \(withdraw\) finished/, text: '' },
  )
  bridge.whisper('Alu', 'Steve', 'Make a small backpack and put the cobblestone into it')
  await s.played()
  assert.match(s.saw(1), /\n {3}#0: 5× Tanned Leather \[Backpack:tannedLeather\] \+ 3× Woven Cotton \[harvestcraft:wovencottonItem\] \+ 1× Steel Ring \[gregtech:gt\.metaitem\.01\/28305\] → 1× Backpack — needs a crafting table \(3x3\)/)
  assert.equal(bridge.bots.get('Alu')?.task?.type, 'craft', `the craft task is running${s.diag()}`)

  // 2. The crafting is done → right-click with the bag once (to see what it is) → learn that it can be opened → put
  //    the cobblestone into the bag → tell the owner.
  //    The mock body does both tasks at once: the results follow that step's tool results, and it goes on within one
  //    turn
  s.play(
    { sees: /Task t2 \(craft\) finished/, toolCalls: [{ name: 'use_item', input: { id: 'Backpack:backpack' } }] },
    { sees: /Task t3 \(use\) finished/, toolCalls: [{ name: 'deposit_items', input: { bag: 'Backpack:backpack', items: [{ id: 'minecraft:cobblestone', count: 64 }] } }] },
    { sees: /Task t4 \(deposit\) finished/, text: 'The backpack is done, and the cobblestone is in it.' },
  )
  bridge.completeTask('Alu')
  await s.told('The backpack is done')
  assert.match(s.allSeen(), /Task t2 \(craft\) finished\. Result: crafted 1× Backpack:backpack "Backpack", freeSlots \d+/)
  // The visible changes after right-clicking: nothing gained or lost, and a GUI was opened
  assert.match(s.allSeen(), /Task t3 \(use\) finished\. Result: used "Backpack"; gained: nothing; lost: nothing; it opened a screen, which was closed again: open_screen with the same item,.*bag opens an item by using it in air only; health 20; food 20; freeSlots \d+/)
  assert.match(s.allSeen(), /Task t4 \(deposit\) finished\. Result: \{"moved":64,"freeSlots":\d+\}/)
  // The task given to the body: the bag is "the GUI that opens when right-clicking with this carried item" and not a
  // position
  assert.deepEqual(
    bridge.requestsOf('task.start').slice(2).map((p) => p.task),
    [
      { type: 'use', item: BAG, dig: false },
      { type: 'deposit', container: { item: BAG }, items: [{ id: 'minecraft:cobblestone', meta: 0, count: 64 }], dig: false },
    ],
  )
  // In the game: the bag is carried, the 64 cobblestone are in the bag, and none are carried loose any more
  const inventory = bridge.bots.get('Alu')!.inventory
  assert.equal(carried(s, BAG), 1)
  assert.equal(inventory.some((i) => i.id === 'minecraft:cobblestone'), false)
  assert.deepEqual(bridge.bags.get('Backpack:backpack'), [{ id: 'minecraft:cobblestone', meta: 0, name: 'Cobblestone', count: 64 }])
})

it('end to end: while a routine runs in the background, the owner sees on the panel\'s overview which step it is on and clicks "stop routine" → the routine stops, the task it was on is canceled, and when woken it knows that the owner stopped it', async ({ s }) => {
  const { bridge } = s
  await s.start()

  // 1. It starts a routine that walks somewhere (with the mock body a walking task ends only when someone says it is
  //    done, so the routine keeps waiting in this step)
  s.play({ toolCalls: [{ name: 'start_routine', input: { code: `log('off we go'); await tool('go_to', { x: 40, z: 40 }); return 'arrived'`, name: 'A walk' } }] }, { text: '' })
  bridge.whisper('Alu', 'Steve', 'Take a walk over there')
  await s.until('the routine started walking', () => bridge.bots.get('Alu')?.task?.type === 'goto')

  // 2. The panel's overview: the routine is running, which step and which task it is waiting for, and the program's
  //    log
  let shown: any
  // The overview is cached briefly, and the routine takes a moment to record the task number: wait until the panel
  // shows the task it is waiting for
  for (let n = 0; n < 50 && shown?.current?.taskId !== 't1'; n++) {
    if (n > 0) await sleep(100)
    shown = (await s.call('GET', '/overview')).json.agent.routine
  }
  assert.ok(shown?.current, `the panel shows the routine and the step it waits for: ${JSON.stringify(shown)}${s.diag()}`)
  assert.deepEqual(
    { id: shown.id, name: shown.name, status: shown.status, calls: shown.calls, actions: shown.actions, tool: shown.current.tool, task: shown.current.taskId, logs: shown.logs },
    { id: 'r1', name: 'A walk', status: 'running', calls: 1, actions: 1, tool: 'go_to', task: 't1', logs: ['off we go'] },
  )

  // 3. The owner clicks "Stop routine": the routine stops and the task it was doing is cancelled; it is woken and
  //    knows that the owner stopped it
  s.play({ sees: /The routine you started has an outcome/, text: 'OK, I will stay.' })
  assert.deepEqual((await s.call('POST', '/routine/stop', {})).json, { stopped: true })
  await s.told('OK, I will stay.', 10_000)
  assert.deepEqual(bridge.requestsOf('task.cancel'), [{ bot: 'Alu', id: 't1' }])
  assert.equal(bridge.bots.get('Alu')?.task, null)
  await s.played()
  assert.match(s.saw(2), /The routine you started has an outcome/)
  assert.match(s.saw(2), /Routine r1 \("A walk"\) was STOPPED: your owner stopped it\. 1 tool call\(s\), 1 task\(s\)/)
  // The cancelled task is only background and didn't wake it for another turn (three model calls in all is what was
  // waited for above)
  assert.match(s.saw(2), /\[Recent events \(background only; no response needed\)\]\n\[[\d:]+\] Task t1 \(goto\) was canceled\./)
  const after = (await s.call('GET', '/overview')).json.agent.routine
  assert.deepEqual([after.status, after.ending], ['stopped', 'your owner stopped it'])
  // None is running any more
  assert.deepEqual((await s.call('POST', '/routine/stop', {})).json, { stopped: false })
})

it('end to end: the owner says "make a copter blade" → it looks up recipes and stock layer by layer and chooses by itself → it finds neither stock nor a recipe for the extruder shape (rod) and is stuck: it hands the chain it found to the talk line as a question, which asks the owner → the owner says that there is one in the extruder, and this sentence goes back to it unchanged → it writes this into a manual of its own, takes the shape out of the extruder\'s input slots and finishes the job', async ({ s }) => {
  const { bridge, talk } = s
  bridge.autoFinishMs = 30
  // The base: the storage has steel ingots, dark steel plates, screws, gears, a screwdriver and a hammer, just no die
  // (rod); an extruder's input slot has one of the owner's
  installMockBase(bridge, [stack(P.steelIngot, 40), stack(P.steelScrew, 3), stack(P.steelGear, 1), stack(P.darkPlate, 4), stack(P.screwdriver, 1), stack(P.hammer, 1)], {}, [stack(P.rodShape, 1)])
  const packdata = path.join(s.dir, 'packdata')
  writePlanFixture(packdata)
  await s.start({ packdata })
  const at = (m: { x: number; y: number; z: number }) => ({ x: m.x, y: m.y, z: m.z })
  const EXTRUDER_AT = at(bridge.machines.find((m) => m.name === 'Advanced Extruder')!)
  const CHEST_AT = at(bridge.containers[0]!)

  // The model: nobody laid out the route for it. It looks things up layer by layer (how it is made → stock → how to
  // make what is missing) and decides the next step after seeing each result.
  // The script lists "what it sees → what it does" in order; when what it sees isn't the next one expected, it does
  // nothing.
  const call = (name: string, input: unknown): MockReply => ({ toolCalls: [{ name, input }] })
  // Telling the owner: stop and leave a sentence (which wakes the talk line; an ordinary report doesn't); what needs
  // an answer is sent as a question
  const say = (message: string): MockReply => ({ text: message })
  const ask = (message: string) => call('report', { text: message, question: true })
  const done = /Task \w+ \(\w+\) finished/
  const script: [RegExp, MockReply][] = [
    [/Steve whispers to you: Make a copter blade/, call('find_recipes', { query: `${P.blades.id}/${P.blades.meta}` })],
    // The blade: 4 wrought iron shafts + 3 steel screws + a steel gear, with a screwdriver → is there stock of these
    [/^Copter Blades \[/, call('find_in_containers', { items: [written(P.shaft), written(P.steelScrew), written(P.steelGear), 'craftingToolScrewdriver'] })],
    // No shafts → look up how shafts are made
    [/IC2:itemRecipePart\/12[^\n]*: none in storage here/, call('find_recipes', { query: `${P.shaft.id}/${P.shaft.meta}` })],
    // Extruder, 9 steel ingots each, needs a die (shaft) → check steel ingots and the die (shaft)
    [/^Shaft \(Refined Iron\) \[/, call('find_in_containers', { items: [written(P.steelIngot), written(P.shaftShape)] })],
    [/miscutils:MU-metaitem\.01\/32040[^\n]*: none in storage here/, call('find_recipes', { query: `${P.shaftShape.id}/${P.shaftShape.meta}` })],
    // Die (shaft): by hand, 4 dark steel plates + die (rod), needs a hammer → check these three
    [/^Extruder Shape \(Shaft\) \[/, call('find_in_containers', { items: [written(P.darkPlate), written(P.rodShape), 'craftingToolHardHammer'] })],
    // No die (rod) in stock → look up how it is made
    [/gregtech:gt\.metaitem\.01\/32351[^\n]*: none in storage here/, call('find_recipes', { query: `${P.rodShape.id}/${P.rodShape.meta}` })],
    // No recipe. Stuck: it sends the chain it found and where it is stuck to the talk line as a question (and waits
    // for the answer), and the talk line asks the owner
    [/Extruder Shape \(Rod\) \[gregtech:gt\.metaitem\.01\/32351\]/, ask('This is what I found: the blades take 4 refined iron shafts, shafts an extruder shape (shaft), and that an extruder shape (rod). The storage has no rod shape and the recipe book no way to make it. Do you have one?')],
    // The owner taught it: it records that as a manual of its own and then fetches as he said
    [/Steve whispers to you: There is one in the extruder/, call('write_manual', { name: 'mold-sources', when: 'When a mold or an extruder shape is missing', text: 'The owner says: when an extruder shape is missing, first look into the input slots of the extruder (withdraw_items with the position of the extruder and fromInputs). He left it in the machine, so ask him before taking it.' })],
    [/^Saved as your manual "mold-sources"/, call('withdraw_items', { container: EXTRUDER_AT, items: [asked(P.rodShape, 1)], fromInputs: true })],
    [done, call('withdraw_items', { container: CHEST_AT, items: [asked(P.darkPlate, 4), asked(P.hammer, 1), asked(P.steelIngot, 36), asked(P.steelScrew, 3), asked(P.steelGear, 1), asked(P.screwdriver, 1)] })],
    [done, call('craft_item', { recipe: R.shaftShape })],
    [done, call('process_items', { machine: EXTRUDER_AT, recipe: R.shaft, rounds: 4, collect: true, wait: 400 })],
    [done, call('craft_item', { recipe: R.blades })],
    [done, say('The copter blades are done.')],
  ]
  s.play(...script.map(([sees, reply]) => ({ sees, ...reply })))

  // 1. It looks things up to the end by itself, gets stuck at the die (rod) and asks the owner; not a single task was
  //    started before that
  bridge.whisper('Alu', 'Steve', 'Make a copter blade')
  // A long question goes out as several messages: read them as one
  const told = (): string => bridge.commandLog.map((c) => c.command.replace(/^tell Steve /, '').trim()).join(' ')
  await s.told('Do you have one?', 20_000)
  assert.equal(bridge.requestsOf('task.start').length, 0, 'nothing is started before the owner answers')
  // What it asks has the chain it found and the thing it is stuck at, by the display names the tools gave
  const question = told()
  assert.match(question, /refined iron shafts.*extruder shape \(shaft\).*extruder shape \(rod\)\. The storage has no rod shape and the recipe book no way to make it/)
  // The work line sent this to the talk line as a question (it doesn't speak to players itself), and the talk line
  // said it to the owner for it
  assert.ok(talk.requests.some((r) => /The work line asks \(it is waiting for an answer; pass one to it with tell_work_line\): This is what I found/.test(JSON.stringify(r.body.messages.at(-1)))))
  assert.ok(s.sights().some((x) => x.startsWith('Sent to the talk line as a question;')))
  // The tools told it facts and chose nothing for it: at the shafts it says where the extruder is and what state it
  // is in
  assert.match(s.sights().find((x) => x.startsWith('Shaft (Refined Iron) ['))!, /\n1\. 压模机 — 1 recipe\(s\); on Advanced Extruder at \(18,64,-8\) MV\n/)

  // 2. The owner taught it with one sentence: it records it as a manual of its own, fetches accordingly and then
  //    finishes the rest
  bridge.whisper('Alu', 'Steve', 'There is one in the extruder, take it out and use it')
  await s.told('The copter blades are done', 30_000)
  // The owner's answer was brought back by the talk line with the original words attached; the work line's context
  // continues, and it goes on from where it was stuck
  assert.ok(s.sights().some((x) => /From the talk line \(it wrote this sentence\): There is one in the extruder, take it out and use it\n[^\n]*\n[^\n]*\n {4}\[[\d:]+\] Steve whispers to you: There is one in the extruder, take it out and use it/.test(x)), s.sights().join('\n---\n'))
  assert.deepEqual(bridge.requestsOf('task.start').map((p) => (p.task as { type: string }).type), ['withdraw', 'withdraw', 'craft', 'process', 'craft'])
  assert.deepEqual(bridge.requestsOf('task.start')[0]!.task, { type: 'withdraw', container: EXTRUDER_AT, items: [stack(P.rodShape, 1)], fromInputs: true, dig: false })
  assert.deepEqual([...bridge.bots.get('Alu')!.recent].reverse().map((task) => task.state), ['done', 'done', 'done', 'done', 'done'])
  assert.deepEqual([carried(s, P.blades), carried(s, P.shaftShape), carried(s, P.rodShape), carried(s, P.steelIngot)], [1, 1, 0, 0])
  // What the owner taught became a manual of its own: in the data directory, marked as written by it (the owner can
  // see, change and delete it on the panel)
  assert.match(fs.readFileSync(path.join(s.dir, 'manuals', 'mold-sources.md'), 'utf8'), /^When a mold or an extruder shape is missing\n\nThe owner says: when an extruder shape is missing, first look into the input slots of the extruder/)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.dir, 'manuals', '.self.json'), 'utf8')), ['mold-sources'])
})

it('end to end: the owner wants 4 refined iron shafts pressed without waiting at the machine → process_items: the materials go in, the extruder starts and the task ends, telling it how long one round and all four take and that products and shape stay in the machine → meanwhile it presses 2 steel plates on the bending machine (put in and left too, with circuit 1 not set back) → it comes back for the products in both machines, and the shape with fromInputs', async ({ s }) => {
  const { bridge } = s
  bridge.autoFinishMs = 30
  installMockBase(bridge, [stack(P.steelIngot, 40), stack(P.shaftShape, 1)])
  const packdata = path.join(s.dir, 'packdata')
  writePlanFixture(packdata)
  await s.start({ packdata })
  const at = (m: { x: number; y: number; z: number }) => ({ x: m.x, y: m.y, z: m.z })
  const extruder = bridge.machines.find((m) => m.name === 'Advanced Extruder')!
  const bender = bridge.machines.find((m) => m.name === 'Basic Bending Machine')!
  const CHEST_AT = at(bridge.containers[0]!)

  const call = (name: string, input: unknown): MockReply => ({ toolCalls: [{ name, input }] })
  const done = /Task \w+ \(withdraw\) finished/
  const script: [RegExp, MockReply][] = [
    [/Steve whispers to you: Press 4 refined iron shafts/, call('withdraw_items', { container: CHEST_AT, items: [asked(P.steelIngot, 38), asked(P.shaftShape, 1)] })],
    [done, call('process_items', { machine: at(extruder), recipe: R.shaft, rounds: 4 })],
    // The extruder was left after loading: while it runs, press two steel plates at the bending machine
    [/Task \w+ \(process\) finished\. Result: put 37 item/, call('process_items', { machine: at(bender), recipe: R.bendSteel, rounds: 2 })],
    [/Task \w+ \(process\) finished\. Result: put 2 item/, call('withdraw_items', { container: at(bender), items: [asked(P.steelPlate, 2)] })],
    [done, call('withdraw_items', { container: at(extruder), items: [asked(P.shaft, 4)] })],
    [done, call('withdraw_items', { container: at(extruder), items: [asked(P.shaftShape, 1)], fromInputs: true })],
    [done, { text: 'All fetched: 4 shafts and 2 steel plates.' }],
  ]
  s.play(...script.map(([sees, reply]) => ({ sees, ...reply })))

  bridge.whisper('Alu', 'Steve', 'Press 4 refined iron shafts, do not wait at the machine')
  await s.told('All fetched', 30_000)

  // What the body was given: no collect, and how many rounds of which recipe this batch is (the body doesn't use it and
  // returns it as it is); this recipe needs no circuit, so the circuit is cleared to 0
  const started = bridge.requestsOf('task.start').map((p) => p.task as Record<string, unknown>)
  assert.deepEqual(started.map((task) => task.type), ['withdraw', 'process', 'process', 'withdraw', 'withdraw', 'withdraw'])
  assert.deepEqual(started[1], { type: 'process', machine: at(extruder), inputs: [stack(P.steelIngot, 36), { ...stack(P.shaftShape, 1), stays: true }], circuit: 0, expect: [stack(P.shaft, 4)], recipe: { ref: R.shaft, rounds: 4, ticks: 1280 }, dig: false })
  // A round on the extruder is 1280 ticks (64 seconds), and at the moment of leaving the first had run 1 second: 63
  // seconds left in this round, and 4×64−1 = 255 seconds for all four
  const left = s.sights().find((x) => /Result: put 37 item/.test(x))!
  assert.match(left, /put 37 item\(s\) into the machine; it started, and the task ended there without waiting for it\. On this machine a round takes 1 min 4 s; the one running has about 1 min 3 s left, all 4 rounds about 4 min 15 s from now\. Nothing reports when it finishes \(find_machines shows whether it is still busy; set_reminder can wake you\)\./)
  // The circuit was cleared to 0 and was 0 before: nothing changed, so it isn't mentioned
  assert.doesNotMatch(left, /Programmed circuit/)
  assert.match(left, /withdraw_items with container \(18,64,-8\) takes the products \(a multiblock: from its output bus\), and with fromInputs: true what sits in its input slots\. The machine stays yours until its products are out:.*; freeSlots \d+/)
  // The bending machine's circuit was set to 1 and not changed back
  assert.match(s.sights().find((x) => /Result: put 2 item/.test(x))!, /a round takes 2\.8 s; the one running has about 1\.8 s left, all 2 rounds about 4\.6 s from now\..*Programmed circuit: now 1, it was 0 \(none\); it stays 1 until someone sets it again/)
  assert.equal(bender.circuit, 1)
  // Everything was in the machine when it came back to fetch it: the products in the output slot, the die in the
  // input slot
  assert.deepEqual([...bridge.bots.get('Alu')!.recent].reverse().map((task) => [task.type, task.state, (task.result as { moved?: number }).moved]), [
    ['withdraw', 'done', 39],
    ['process', 'done', undefined],
    ['process', 'done', undefined],
    ['withdraw', 'done', 2],
    ['withdraw', 'done', 4],
    ['withdraw', 'done', 1],
  ])
  assert.deepEqual([carried(s, P.shaft), carried(s, P.shaftShape), carried(s, P.steelPlate), carried(s, P.steelIngot)], [4, 1, 2, 0])
})

it('end to end: going online and offline automatically is on → with no real people on the server and nothing to do it goes offline by itself after a few seconds (not "taken offline") → the owner sends an instruction from the panel: it comes online first and the instruction reaches the talk line as usual → it goes offline again when done → the brain restarts: it stays offline and isn\'t called up → a real person joins: it comes online → after the owner takes it offline by hand, it doesn\'t come up when someone joins', async ({ s }) => {
  const { bridge, llm, talk } = s
  bridge.players = []
  llm.fallback = () => ({ text: '' })
  // The owner wants it online; automatic login and logout is on, and with nobody there and nothing to do it goes
  // offline after 3 seconds (0.05 minutes)
  await s.start({ config: () => ({
    bot: { name: 'Alu', wantOnline: true, presence: { idleOffline: true, idleMinutes: 0.05 }, environment: { name: 'Test server', rules: 'Use materials freely.' } },
  }) })
  const alu = () => bridge.bots.get('Alu')!
  const saved = () => s.config().bot as { wantOnline: boolean; awayIdle: boolean }

  // 1. Connected to the game, it comes online as the owner wants; with nobody there and nothing to do it goes offline
  //    by itself after a few seconds
  await s.until('it came online', () => alu().online)
  await s.until('it went offline by itself', () => !alu().online, 15_000)
  const first = await s.untilLogged('Alu went offline by itself: no humans on the server and nothing on its hands for 0.05 minutes. It comes back by itself when a human joins, the owner sends a direct message, or one of its reminders is due.')
  // It went offline by itself: the owner's choice is still "online", and it wasn't taken for "taken offline by
  // someone"
  assert.deepEqual(saved(), { ...saved(), wantOnline: true, awayIdle: true })
  assert.equal(first.some((x) => x.includes('was taken offline')), false)
  assert.equal((await s.ok('GET', '/status')).agents[1].body.awayIdle, true)
  // On the panel the owner records an entry in the base methods (what a machine is for): it is the same list the bot
  // uses
  assert.equal((await s.ok('PUT', '/methods', { machine: { x: 1, y: 64, z: 2 }, does: 'only makes wires' })).entry.key, 'machine:1,64,2')

  // 2. The owner sends a command on the panel: it comes online first, and the command reaches the talk line as usual
  await s.ok('POST', '/command', { text: 'See how many steel ingots the storage still has' })
  assert.equal(alu().online, true)
  await s.until('the command reached the talk line', () => talk.requests.some((r) => JSON.stringify(r.body.messages).includes('See how many steel ingots the storage still has')))
  await s.untilLogged('Alu came online by itself: The owner sent an instruction from the panel.')
  // "This world" from the settings is in the prompt of its turn
  assert.ok(talk.requests.some((r) => JSON.stringify(r.body).includes('You are in the world \\"Test server\\".') && JSON.stringify(r.body).includes('Use materials freely.')))
  // The entry just recorded on the panel is there too: the prompt says that 1 machine has a recorded purpose
  assert.ok(talk.requests.some((r) => JSON.stringify(r.body).includes('# Base methods') && JSON.stringify(r.body).includes('Also recorded: what 1 machine is for')))
  // The job is done and still nobody is there: offline again
  await s.until('it went offline again', () => !alu().online, 20_000)
  assert.equal(saved().awayIdle, true)

  // 3. The brain restarts: it is offline automatically at the moment, and isn't called out after connecting to the
  //    game
  const spawns = bridge.requestsOf('bot.spawn').length
  await s.stop()
  await s.launchAgain()
  await sleep(1200)
  assert.deepEqual([alu().online, bridge.requestsOf('bot.spawn').length, saved().awayIdle], [false, spawns, true], (await s.logged()).join('\n'))

  // 4. A real person joins: it comes online (the body tells the brain about people joining even when it isn't online)
  bridge.playerJoin('Steve')
  await s.until('it came back for Steve', () => alu().online)
  await s.untilLogged('Alu came online by itself: Steve joined the server.')
  assert.equal(saved().awayIdle, false)
  // It doesn't go offline while people are there
  await sleep(3600)
  assert.equal(alu().online, true)

  // 5. The owner clicks "Go offline" by hand: when people leave and come back after that, it doesn't come online
  //    either
  await s.ok('POST', '/bot/despawn', {})
  assert.deepEqual([alu().online, saved().wantOnline, saved().awayIdle], [false, false, false])
  bridge.playerLeave('Steve')
  bridge.playerJoin('Steve')
  await sleep(1200)
  assert.equal(alu().online, false)
})

it("end to end: the owner has it smelt steel ingots in the furnace nearby (a machine the body doesn't know) → find_machines recognises it by the recipe book → process_items simply tries, and nothing starts without fuel → it opens the furnace's screen, looks at the slots, shift-clicks the charcoal in → the next try starts with the screen still open: the body closes it and says so, and the ingots are smelted", async ({ s }) => {
  const { bridge } = s
  bridge.autoFinishMs = 30
  const alu = bridge.bots.get('Alu')!
  const FURNACE = { x: Math.floor(alu.pos.x) + 2, y: Math.floor(alu.pos.y), z: Math.floor(alu.pos.z) }
  const CHARCOAL = { id: 'minecraft:coal', meta: 1 }
  // This world has no machines the body knows, only a vanilla furnace: two slots that accept things (ingredient,
  // fuel) and an output slot. It needs charcoal to smelt steel dust
  bridge.machines = []
  bridge.devices = [
    {
      ...FURNACE,
      id: 'minecraft:furnace',
      name: 'Furnace',
      slots: [{ kind: 'in' }, { kind: 'in' }, { kind: 'out' }],
      recipes: [{ inputs: [{ ...P.steelDust, count: 1 }], fuel: CHARCOAL, outputs: [{ ...P.steelIngot, count: 1, name: 'Steel Ingot' }] }],
    },
  ]
  alu.inventory = [
    { slot: 0, ...P.steelDust, count: 2, name: 'Steel Dust' },
    { slot: 4, ...CHARCOAL, count: 1, name: 'Charcoal' },
  ]
  const packdata = path.join(s.dir, 'packdata')
  writePlanFixture(packdata)
  await s.start({ packdata })

  const smelt = { name: 'process_items', input: { machine: FURNACE, recipe: R.furnaceSteel, rounds: 2, collect: true } }
  s.play(
    { sees: /Steve whispers to you: Use the furnace nearby/, toolCalls: [{ name: 'find_machines', input: {} }] },
    // The furnace was recognized: try it right away by the recipe
    { sees: /other machine\(s\)/, toolCalls: [smelt] },
    // It didn't start: open the GUI and look
    { sees: /Task \w+ \(process\) failed/, toolCalls: [{ name: 'open_screen', input: { at: FURNACE } }] },
    // The charcoal is still in its own inventory: Shift-click it into the furnace; once it is in, try again with
    // the screen left open
    { sees: /^Screen "Furnace" is open[\s\S]*Your own inventory[\s\S]*\n- slot 7: \d+× Charcoal /, toolCalls: [{ name: 'click_slot', input: { slot: 7, shift: true } }] },
    { sees: /^Screen "Furnace" is open(?![\s\S]*Your own inventory[\s\S]*Charcoal)/, toolCalls: [smelt] },
    { sees: /Task \w+ \(process\) finished/, text: 'The steel ingots are done.' },
  )

  bridge.whisper('Alu', 'Steve', 'Use the furnace nearby to smelt the steel dust into ingots')
  await s.told('The steel ingots are done', 30_000)

  // find_machines: the body has none, and this furnace was recognized by the recipe book
  const found = s.sights().find((x) => /other machine\(s\)/.test(x))!
  assert.match(found, new RegExp(`\\n- \\(${FURNACE.x},${FURNACE.y},${FURNACE.z}\\) "Furnace": runs "烧制" recipes$`))
  // Two process tasks: the body is given the machine's position and the ingredients worked out from the recipe,
  // without a programmed circuit
  const tasks = bridge.requestsOf('task.start').map((p) => p.task)
  assert.deepEqual(tasks, [
    { type: 'process', machine: FURNACE, inputs: [stack(P.steelDust, 2)], expect: [stack(P.steelIngot, 2)], dig: false, collect: true },
    { type: 'process', machine: FURNACE, inputs: [stack(P.steelDust, 2)], expect: [stack(P.steelIngot, 2)], dig: false, collect: true },
  ])
  // The furnace's screen was still open when the second task started: the body closed it, and the answer to
  // starting the task says so, once
  const closed = 'The screen you had open (Furnace) was closed first.'
  assert.deepEqual(s.sights().find((x) => x.startsWith(closed))!.split('\n').slice(0, 2), [closed, 'Task t2 (process) started. Its outcome comes to you by itself when it ends.'])
  assert.doesNotMatch(s.sights().find((x) => /Task t2 \(process\) finished/.test(x))!, /finished\.[^\n]*\nThe screen you had open/)
  assert.deepEqual([...alu.recent].reverse().map((task) => [task.type, task.state]), [['process', 'failed'], ['process', 'done']])
  // The reason it was given when the first one failed is the body's wording for "machines it doesn't know": nothing
  // inside changed
  assert.match(s.sights().find((x) => /\(process\) failed/.test(x))!, /nothing inside it changed in 10 seconds/)
  // The GUI: it sees the furnace's own three slots (two that accept things, one output) and what is in its inventory;
  // it clicks the charcoal slot of its own inventory
  const opened = s.sights().find((x) => x.startsWith('Screen "Furnace" is open'))!
  assert.deepEqual(opened.split('\n').slice(1, 8), [
    'Its slots (3):',
    '- slots 0–1: empty (2)',
    '- slot 2 (OUTPUT: products appear here, nothing can be put in): empty',
    'Your own inventory (only the slots holding something):',
    '- slot 3: 2× Steel Dust [gregtech:gt.metaitem.01/2305]',
    '- slot 7: 1× Charcoal [minecraft:coal/1]',
    'Nothing on your cursor.',
  ])
  assert.deepEqual(bridge.requestsOf('screen.click'), [{ bot: 'Alu', slot: 7, shift: true }])
  assert.equal(bridge.requestsOf('screen.close').length, 0)
  // It worked: the steel ingots are carried, and the steel dust and charcoal are used up
  assert.deepEqual([carried(s, P.steelIngot), carried(s, P.steelDust), carried(s, CHARCOAL)], [2, 0, 0])
})

it('end to end: the data the panel gets: while the model is thinking the state shows which step of which turn; every model call is one entry in the log (time, tokens, cache hits, how it ended), and tools it called directly are marked with their step; a routine is one summary that is updated plus the step that failed, and the details of every step can be looked up; the state has an entry for each line, with the routine and the body under the work line', async ({ s }) => {
  const { bridge, llm } = s
  await s.start({ config: () => ({ providers: [{ id: 'mock', label: 'Main', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }] }) })
  const lines = async () => (await s.call('GET', '/status')).json.agents as any[]
  /** The work line's entry (the routine and the body hang below it). */
  const main = async () => (await lines()).find((a) => a.agent === 'work')
  /** Keeps asking for the state until it looks as wanted. */
  const until = (what: string, ok: (agent: any) => boolean) =>
    s.until(`the status to show ${what}`, async () => {
      const agent = await main()
      return ok(agent) && agent
    })

  // Nothing to do: both lines' models are idle, each the one chosen for it; there is no routine, and the body is
  // idle. The talk line's entry has no routine and no body
  const [talkIdle, idle] = await lines()
  assert.deepEqual([idle.agent, idle.name, idle.model.state, idle.model.provider, idle.model.model, idle.turn, idle.routine, idle.lastRoutine, idle.waitingAnswer, idle.lastReport], ['work', 'Alu', 'idle', 'Main', 'claude-e2e', null, null, null, null, null])
  assert.deepEqual(idle.body, { online: true, task: null, queue: [] })
  assert.deepEqual([talkIdle.agent, talkIdle.title, talkIdle.model.state, talkIdle.model.provider, talkIdle.model.model, talkIdle.turn, 'routine' in talkIdle, 'body' in talkIdle], ['talk', 'Talk line', 'idle', 'talk', 'talk-e2e', null, false, false])
  assert.deepEqual([talkIdle.history, idle.history], [{ turns: 0, hasSummary: false, estimatedTokens: 0, threshold: 120000 }, { turns: 0, hasSummary: false, estimatedTokens: 0, threshold: 240000 }])

  // The routine: look at itself → a step with wrong arguments (an error) → walk somewhere (which the mock body ends
  // only when told, so it stays in this step)
  const code = `await tool('get_status')\nlog('had a look')\nawait tool('withdraw_items', { container: { x: 1 } })\nawait tool('go_to', { x: 40, z: 40 })\nreturn 'arrived'`
  s.play(
    // Step 1 thinks a little longer: meanwhile the state shows "thinking"
    { toolCalls: [{ name: 'get_status', input: {} }], usage: { input: 200, output: 20, cacheRead: 800 }, delayMs: 700 },
    { toolCalls: [{ name: 'start_routine', input: { code, name: 'A walk' } }], usage: { input: 300, output: 30 } },
    { text: '', usage: { input: 310, output: 5 } },
  )
  bridge.whisper('Alu', 'Steve', 'Take a walk over there')

  // 1. The work line's model is thinking: which turn, which step, since when, and why this turn was started
  const thinking = await until('the model thinking', (a) => a.model.state === 'thinking')
  assert.deepEqual([thinking.model.step, thinking.model.purpose, thinking.turn.steps, thinking.turn.maxSteps, thinking.turn.about], [1, 'turn', 0, 60, 'From the talk line: Take a walk over there'])
  assert.equal(thinking.model.turn, thinking.turn.id)
  assert.ok(Math.abs(Date.now() - thinking.model.since) < 5000, JSON.stringify(thinking.model))

  // 2. The routine has reached the walking step: the state has all three separately: the model is idle, the routine
  //    is running (live counts, which step it is waiting for), the body is walking
  await s.until('the routine is walking', () => bridge.bots.get('Alu')?.task?.type === 'goto')
  const walking = await until('the routine waiting for its task', (a) => a.model.state === 'idle' && a.routine?.waitingTask === 't1' && a.body.task?.id === 't1')
  assert.deepEqual(
    { id: walking.routine.id, name: walking.routine.name, status: walking.routine.status, calls: walking.routine.calls, tasks: walking.routine.tasks, errors: walking.routine.errors, limitMs: walking.routine.limitMs },
    { id: 'r1', name: 'A walk', status: 'running', calls: 3, tasks: 1, errors: 1, limitMs: 120 * 60_000 },
  )
  assert.match(walking.routine.waiting, /^go_to \{"x":40,"z":40\}$/)
  assert.deepEqual([walking.body.online, walking.body.task.type, walking.body.task.state, walking.body.queue], [true, 'goto', 'running', []])
  assert.deepEqual([walking.turn, walking.model.lastCall.ok, walking.model.lastCall.inputTokens], [null, true, 310])

  // 3. The log: this turn's three model calls each have an entry with duration, tokens, cache hits and how they
  //    ended; tools it called directly are marked with their step
  const log = (await s.call('GET', '/log')).json.entries as any[]
  const turn = thinking.turn.id
  const calls = log.filter((e) => e.kind === 'model_call' && e.agent === 'work')
  assert.deepEqual(
    calls.map((e) => [e.turn, e.step, e.call.state, e.call.purpose, e.call.stop, e.call.toolCalls, e.call.inputTokens, e.call.outputTokens, e.call.cacheReadTokens ?? null, e.call.model]),
    [
      // 800 of the 1000 input tokens are cache hits
      [turn, 1, 'done', 'turn', 'tool_calls', 1, 1000, 20, 800, 'claude-e2e'],
      [turn, 2, 'done', 'turn', 'tool_calls', 1, 300, 30, null, 'claude-e2e'],
      [turn, 3, 'done', 'turn', 'end', 0, 310, 5, null, 'claude-e2e'],
    ],
  )
  assert.ok(calls[0].call.ms >= 700 && calls[0].call.ms < 10_000, `the first call took ${calls[0].call.ms} ms`)
  assert.match(calls[0].text, /^Step 1: \d+\.\d s, 1000 \(800 from cache\) in \/ 20 out tokens, wants to call 1 tool$/)
  assert.match(calls[2].text, /^Step 3: \d+\.\d s, 310 in \/ 5 out tokens, done talking$/)
  assert.deepEqual(
    log.filter((e) => e.source === 'model' && e.agent === 'work').map((e) => [e.kind, e.who, e.turn, e.step]),
    [
      ['tool_call', 'get_status', turn, 1],
      ['tool_result', 'get_status', turn, 1],
      ['tool_call', 'start_routine', turn, 2],
      ['tool_result', 'start_routine', turn, 2],
    ],
  )
  // A model_call comes before the tools of its step
  const at = (pick: (e: any) => boolean) => log.findIndex(pick)
  assert.ok(at((e) => e.kind === 'model_call' && e.agent === 'work' && e.step === 2) < at((e) => e.kind === 'tool_call' && e.who === 'start_routine'))
  // The talk line's own turn (handing over the owner's words) has another number, and its model calls and tools are
  // marked as the talk line's; handing over is a relay
  const talkCalls = log.filter((e) => e.kind === 'model_call' && e.agent === 'talk')
  assert.ok(talkCalls.length >= 1 && talkCalls.every((e) => e.turn !== turn && e.call.model === 'talk-e2e'), JSON.stringify(talkCalls))
  assert.deepEqual(log.filter((e) => e.kind === 'relay').map((e) => [e.agent, e.turn, e.relay.type, e.relay.quotes, e.text]), [['talk', talkCalls[0].turn, 'tell', 1, 'Talk line → work line: Take a walk over there']])
  assert.deepEqual(log.filter((e) => e.who === 'tell_work_line').map((e) => [e.kind, e.agent, e.source]), [['tool_call', 'talk', 'model'], ['tool_result', 'talk', 'model']])

  // The routine's three calls don't have two entries each: there is one summary that keeps updating (running), plus
  // the step that failed; the entry for the start has the structured view
  const ofRun = log.filter((e) => e.runId === 'r1')
  assert.deepEqual(ofRun.map((e) => [e.kind, e.source, e.who ?? null, e.isError === true]), [
    ['info', 'routine', null, false],
    ['run', 'routine', null, false],
    ['tool_result', 'routine', 'withdraw_items', true],
  ])
  assert.deepEqual([ofRun[0].text, ofRun[0].detail, ofRun[0].run.status, ofRun[0].run.calls], ['Routine r1 (A walk) started running in the background.', code, 'running', 0])
  assert.equal(ofRun[2].text, '[routine r1 #2] Invalid arguments for withdraw_items: items is required; container.y is required; container.z is required')
  const summaryId = ofRun[1].id
  assert.deepEqual([ofRun[1].run.id, ofRun[1].run.kind, ofRun[1].run.name, ofRun[1].run.status], ['r1', 'routine', 'A walk', 'running'])

  // 4. It arrived: the routine finishes. The summary becomes final in place (with the same id), and there is another
  //    entry for the end
  s.play({ sees: /Routine r1/, text: '', usage: { input: 400, output: 3 } })
  bridge.completeTask('Alu')
  const done = await until('the routine finished', (a) => a.lastRoutine?.status === 'done' && a.model.state === 'idle' && a.turn === null && a.model.lastCall?.inputTokens === 400)
  assert.deepEqual([done.routine, done.lastRoutine.calls, done.lastRoutine.tasks, done.lastRoutine.errors, done.lastRoutine.ending, done.lastRoutine.endingText, done.body.task], [null, 3, 1, 1, 'the program finished', 'the program ran to its end', null])
  const later = (await s.call('GET', '/log')).json.entries as any[]
  const summary = later.filter((e) => e.kind === 'run')
  assert.deepEqual(summary.map((e) => [e.id, e.run.status, e.run.calls, e.run.tasks, e.run.errors, typeof e.run.endedAt]), [[summaryId, 'done', 3, 1, 1, 'number']])
  assert.match(summary[0].text, /^Routine r1 \(A walk\): finished, tool calls: 3, tasks started: 1, errors: 1, \d+ s$/)
  const ended = later.filter((e) => e.runId === 'r1').at(-1)
  assert.deepEqual([ended.kind, ended.source, ended.text, ended.run.status, ended.run.calls], ['info', 'routine', 'Routine r1 (A walk) finished (tool calls: 3, tasks started: 1)', 'done', 3])

  // 5. The details of each step can be read page by page for a run (arguments, full results, durations, tasks
  //    started)
  const runs = (await s.call('GET', '/runs')).json.runs as any[]
  assert.deepEqual(runs.map((r) => [r.id, r.kind, r.name, r.status, r.calls, r.tasks, r.errors]), [['r1', 'routine', 'A walk', 'done', 3, 1, 1]])
  assert.equal(runs[0].file, summary[0].run.file)
  const first = (await s.call('GET', `/runs/records?file=${encodeURIComponent(runs[0].file)}&limit=3`)).json
  assert.deepEqual([first.file, first.total, first.next], [runs[0].file, 6, 3])
  assert.deepEqual(first.records.map((r: any) => [r.t, r.tool ?? r.text ?? r.name]), [['start', 'A walk'], ['call', 'get_status'], ['log', 'had a look']])
  assert.equal(first.records[0].code, code)
  assert.match(first.records[1].text, /^Alu: online in overworld \(dim 0\) at block \(10,64,-4\), health 20\/20, food 20\nHolding: /)
  // Read the next page; it can also be found by number (the most recent run with that number)
  const rest = (await s.call('GET', `/runs/records?id=r1&after=${first.next}`)).json
  assert.deepEqual([rest.total, rest.next], [6, 6])
  assert.deepEqual(
    rest.records.map((r: any) => (r.t === 'call' ? [r.n, r.tool, r.ok, r.input, r.task ?? null] : r.t === 'end' ? [r.status, r.calls, r.tasks, r.errors, r.value] : r.t)),
    [
      [2, 'withdraw_items', false, { container: { x: 1 } }, null],
      [3, 'go_to', true, { x: 40, z: 40 }, 't1'],
      ['done', 3, 1, 1, 'arrived'],
    ],
  )
  assert.equal((await s.call('GET', '/runs/records?id=r9')).status, 404)

  // 6. Paging back through the log: the entries right before a given one, in unchanged order; at the very beginning
  //    more is false
  const ids = later.map((e) => e.id)
  const page = (await s.call('GET', `/log?before=${ids[5]}&limit=3`)).json
  assert.deepEqual([page.entries.map((e: any) => e.id), page.more], [ids.slice(2, 5), true])
  assert.deepEqual((await s.call('GET', `/log?before=${ids[2]}&limit=50`)).json, { entries: later.slice(0, 2), more: false })
  // Following it forward: only new entries; more is true when they don't fit into one answer
  const tail = (await s.call('GET', `/log?after=${ids[ids.length - 3]}`)).json
  assert.deepEqual([tail.entries.map((e: any) => e.id), tail.more], [ids.slice(-2), false])
  assert.deepEqual([(await s.call('GET', '/log?after=0&limit=2')).json.entries.map((e: any) => e.id), (await s.call('GET', '/log?after=0&limit=2')).json.more], [ids.slice(-2), true])
})

it("end to end: starting with a data directory from when there was only one line → the configuration gets the talk line's settings, the original file is kept, and an old persona the owner edited is cleared with a note in the log; the old history and what concerns tasks go to the work line, and the chat sentence queued goes to the talk line; afterwards both lines work as usual", async ({ s }) => {
  const { bridge, llm, talk } = s
  // After the upgrade both lines use the one model that was chosen by default: the same API answers by "which line
  // sent this": the talk line only relays, the work line answers with a sentence
  llm.fallback = (req) => {
    if (isTalkLine(req)) return talk.fallback!(req)
    const last = JSON.stringify(req.body.messages.at(-1))
    return /put the cobblestone in too/.test(last) ? { text: 'The cobblestone is in too.' } : { text: '' }
  }
  // Data from before the upgrade: a version 2 config (with a persona changed by the owner), a history of one turn
  // with say, and an unprocessed chat message and finished task in the queue
  const oldConfig = () => ({
    version: 2,
    bot: { name: 'Alu', systemPrompt: 'You are {{name}}. Players only see what you say with say. Work goes through tasks.', limits: { maxSteps: 40, historyTokenThreshold: 180_000 } },
    providers: [{ id: 'mock', label: 'Main', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', models: [{ id: 'm1', name: 'claude-e2e', label: '' }] }],
    activeModelId: 'm1',
  })
  const oldHistory = {
    summary: '',
    nextTurnId: 8,
    turns: [
      {
        id: 7,
        startedAt: Date.now() - 3_600_000,
        messages: [
          { role: 'user', content: [{ type: 'text', text: '[For you to handle]\n[10:00:00] Steve says: Alu put the dirt into the chest' }] },
          { role: 'assistant', content: [{ type: 'tool_call', id: 'old1', name: 'say', input: { message: 'OK' } }] },
          { role: 'user', content: [{ type: 'tool_result', toolCallId: 'old1', content: 'Said in public chat.' }] },
        ],
      },
    ],
  }
  s.write('history.json', oldHistory)
  const now = Date.now()
  s.write('agent-state.json', {
    tracked: [],
    endedSeen: ['t7'],
    queue: [
      { type: 'chat', time: now, player: 'Steve', message: 'Alu put the cobblestone in too', isBot: false },
      { type: 'task_ended', time: now, task: { id: 't7', type: 'deposit', state: 'done', result: { moved: 64 } } },
    ],
  })
  await s.start({ config: oldConfig, talkModel: false })

  // 1. The queued chat message goes to the talk line, which hands it to the work line; what the work line says when
  //    done is told to the owner by the talk line
  await s.until('the owner was told', () => bridge.commandLog.some((c) => c.command === 'tell Steve The cobblestone is in too.'), 15_000)
  const talkSaw = llm.requests.filter(isTalkLine).map((r) => JSON.stringify(r.body.messages))
  const workSaw = llm.requests.filter((r) => !isTalkLine(r)).map((r) => JSON.stringify(r.body.messages))
  // The talk line starts with an empty history: the first time it sees only that chat message, neither the old
  // history nor the task event
  assert.equal(llm.requests.filter(isTalkLine)[0]!.body.messages.length, 1)
  assert.match(talkSaw[0]!, /The brain has just restarted/)
  assert.match(talkSaw[0]!, /Steve says: Alu put the cobblestone in too/)
  assert.equal(talkSaw.some((x) => x.includes('put the dirt into the chest') || x.includes('Task t7')), false)
  // The work line continues the old history: it has the turn from before the upgrade in which it spoke with say; the
  // end of the task is its business; and it is told where this history comes from
  assert.ok(workSaw[0]!.includes('Alu put the dirt into the chest') && workSaw[0]!.includes('"name":"say"'), workSaw[0])
  assert.ok(workSaw.some((x) => /Task t7 \(deposit\) finished/.test(x)))
  assert.ok(workSaw.some((x) => x.includes('The brain has been upgraded: \\"talking to people\\" and \\"operating the body\\" are now two separate lines, and you are the work line.')))
  // The work line's list doesn't have say any more
  assert.equal(llm.requests.filter((r) => !isTalkLine(r)).some((r) => (r.body.tools as { name: string }[]).some((x) => x.name === 'say')), false)

  // 2. The config: the talk line's fields were added (the same as what was chosen before), the old limit is the work
  //    line's; a copy of the original file was kept; the old persona was cleared
  const saved = s.read('config.json')
  assert.deepEqual([saved.version, saved.activeProviderId, saved.activeModelId, saved.talkProviderId, saved.talkModelId], [3, 'mock', 'm1', 'mock', 'm1'])
  assert.deepEqual([saved.bot.limits.maxSteps, saved.bot.limits.historyTokenThreshold, saved.bot.limits.talkMaxSteps, saved.bot.limits.talkHistoryTokenThreshold, saved.bot.systemPrompt], [40, 180_000, 20, 120_000, ''])
  assert.equal(fs.readFileSync(path.join(s.dir, 'config.json.v2.bak'), 'utf8'), s.startConfig)
  assert.equal(fs.statSync(path.join(s.dir, 'config.json.v2.bak')).mode & 0o777, 0o600)
  // The talk line uses the new default speaking style and not the old persona
  const talkSystem = JSON.stringify(llm.requests.filter(isTalkLine)[0]!.body.system)
  assert.ok(talkSystem.includes('Your text reaches only the owner') && !talkSystem.includes('Players only see what you say with say'))

  // 3. The log tells both; in the state each line has a history of its own
  const log = ((await s.call('GET', '/log')).json.entries as { kind: string; text: string }[]).map((e) => e.text)
  assert.ok(log.some((text) => text.startsWith('Brain upgrade: from this start on, the brain has a talk line and a work line.')), log.join('\n'))
  assert.ok(log.some((text) => /^Config upgrade: the persona prompt edited on the panel was the whole core prompt from before the split into a talk line and a work line.*is kept in bot\.systemPrompt in .*config\.json\.v2\.bak/.test(text)), log.join('\n'))
  const [talkState, workState] = (await s.call('GET', '/status')).json.agents
  assert.ok(talkState.history.turns >= 1 && workState.history.turns >= 2, JSON.stringify([talkState.history, workState.history]))
  assert.equal(workState.history.threshold, 180_000)

  // 4. Start once more: it isn't treated as an upgrade again, the copy isn't touched, and it isn't said again
  await s.stop()
  for (const name of ['talk-state.json', 'talk-history.json', 'history.json', 'agent-state.json']) assert.ok(fs.existsSync(path.join(s.dir, name)), name)
  await s.launchAgain()
  const log2 = await s.logged()
  assert.equal(log2.filter((text) => text.startsWith('Brain upgrade: ')).length, 1)
  assert.equal(log2.filter((text) => text.startsWith('Config upgrade: ')).length, 1)
  await s.stop()
})

it('end to end: the owner says that the mold is in a cover of the fluid solidifier → searching the storage it finds it "in the cover on the west side of that machine" → it takes it from the container the result names (with the side and "sneaking") → the mold is in its inventory; looking at the machine again it sees the fluids in the tanks and the covers on every side, and can bring up all the data the machine stores', async ({ s }) => {
  const { bridge } = s
  const GT = 'gregtech:gt.metaitem.01'
  const SOLIDIFIER = { x: 20, y: 65, z: -8 }
  const MOLD = { id: GT, meta: 32322, count: 1, name: 'Mold (Ring)' }
  // A fluid solidifier: the "slot extension" cover on its west side has the mold (ring), and its tank 144 mB of
  // molten steel
  bridge.machines = [
    {
      ...SOLIDIFIER, name: 'Basic Fluid Solidifier', recipes: 'Fluid Solidifier', tier: 'LV', inputSlots: 1, storedEU: 4000, inputVoltage: 32,
      covers: [{ side: 'west', id: GT, meta: 32380, name: 'Basic Item Holder', slots: 9, items: [MOLD] }],
      tanks: [{ fluid: 'molten.steel', name: 'Molten Steel', amount: 144, capacity: 16000 }],
      says: ['Fluid Solidifier', 'Progress: 0 s / 0 s'],
      saved: { mActive: 0, mFluid: { FluidName: 'molten.steel', Amount: 144 }, 'gt.covers': [{ side: 4, items: [{ item: GT, meta: 32322, count: 1, name: 'Mold (Ring)' }] }] },
    },
  ]
  await s.start()
  s.play(
    { toolCalls: [{ name: 'find_in_containers', input: { items: [`${GT}/32322`], radius: 32 } }] },
    // The container to fetch from is written as in the line that was found
    { toolCalls: [{ name: 'withdraw_items', input: { container: { ...SOLIDIFIER, side: 'west', sneak: true }, items: [{ id: `${GT}/32322`, count: 1 }] } }] },
    { sees: /Task t1 \(withdraw\) finished/, toolCalls: [{ name: 'inspect_block', input: SOLIDIFIER }, { name: 'inspect_block', input: { ...SOLIDIFIER, detail: true } }] },
    { text: 'Got the mold.' },
  )
  bridge.whisper('Alu', 'Steve', 'The mold (ring) is in a cover of the fluid solidifier, take it out')
  await s.told('Got the mold')

  // The line found: which machine, which side, which cover, and the container to fetch it with
  assert.match(s.saw(1), /\n {2}- \(20,65,-8\) Basic Fluid Solidifier, in the cover "Basic Item Holder" on its west face: 1 — container \{x: 20, y: 65, z: -8, side: "west", sneak: true\}\n/)
  // The fetch task the body received has the side and "sneaking"; the mold really went from the cover into the
  // inventory
  assert.deepEqual(bridge.requestsOf('task.start').map((p) => p.task), [{ type: 'withdraw', container: { ...SOLIDIFIER, side: 'west', sneak: true }, items: [{ id: GT, meta: 32322, count: 1 }], dig: false }])
  assert.equal(carried(s, MOLD), 1)
  assert.deepEqual(bridge.machines[0]!.covers![0]!.items, [])
  // Looking at the machine again after fetching: the fluid in its tank, and the cover on its west side (now empty);
  // with detail also what it says itself and all the data it stores
  const looked = s.saw(3)
  assert.match(looked, /\(20,65,-8\): gregtech:gt\.blockmachines "Basic Fluid Solidifier" \[solid, tileEntity, inventory\] hardness 2\ntank: 144 of 16000 mB Molten Steel \[fluid molten\.steel\]\ncover on its west face: Basic Item Holder \[gregtech:gt\.metaitem\.01\/32380\], 0\/9 slots used: empty\n/)
  assert.match(looked, /What it says of itself \(as to a scanner\):\n {2}Fluid Solidifier\n {2}Progress: 0 s \/ 0 s\nIts own saved data, whole \(class gregtech\.api\.metatileentity\.BaseMetaTileEntity\); the keys are its internal names, the values raw:\n {2}mActive: 0\n {2}mFluid: \{"FluidName":"molten\.steel","Amount":144\}\n {2}gt\.covers: \[\{"side":4,"items":\[\{"item":"gregtech:gt\.metaitem\.01","meta":32322,"count":1,"name":"Mold \(Ring\)"\}\]\}\]/)
})

it('end to end: the owner renames it on the panel while it is online → the body has it come online again under the new name, still the same player (the uuid stays) → the brain doesn\'t take this as "taken offline", it is online and knows that it changed its name, and afterwards goes online and offline under the new name', async ({ s }) => {
  const { bridge, llm } = s
  llm.fallback = () => ({ text: '' })
  await s.start({ config: () => ({ bot: { name: 'Alu', wantOnline: true } }) })
  const saved = () => s.config().bot as { name: string; wantOnline: boolean }
  await s.until('it is online', async () => (await s.ok('GET', '/status')).agents[1].body.online === true)
  const uuid = bridge.bots.get('Alu')!.uuid

  const renamed = await s.ok('PUT', '/bot', { name: 'Lua' })
  assert.deepEqual(renamed.game, { state: 'applied', online: true, renamed: { was: 'Alu', name: 'Lua' } })
  assert.deepEqual([...bridge.bots.keys()], ['Lua'])
  assert.deepEqual([bridge.bots.get('Lua')!.uuid, bridge.bots.get('Lua')!.online], [uuid, true])
  // Going offline in order to come back online doesn't count as "taken offline": the owner's choice is still "online"
  assert.deepEqual([saved().name, saved().wantOnline], ['Lua', true])
  await s.untilLogged('You came back online under a new name, Lua (you were Alu); you are the same player')
  assert.equal((await s.logged()).some((x) => x.includes('was taken offline')), false)
  const status = await s.ok('GET', '/status')
  assert.deepEqual([status.agents[1].name, status.agents[1].body.online], ['Lua', true])

  // Going online and offline on the panel afterwards concerns the player with the new name, and no extra one called
  // Alu appears
  await s.ok('POST', '/bot/despawn', {})
  await s.ok('POST', '/bot/spawn', {})
  assert.deepEqual(bridge.requestsOf('bot.despawn').at(-1), { bot: 'Lua' })
  assert.deepEqual(bridge.requestsOf('bot.spawn').at(-1), { name: 'Lua' })
  assert.deepEqual([...bridge.bots.keys()], ['Lua'])
})
