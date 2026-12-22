// End to end: mock bridge + mock model service + the real src/main.ts (as a child process).
// Acting as the owner does: read the password in the startup output → log in to the panel → configure a model → bring
// the bot online → say something in the game.
// From that chat message it goes all the way: the talk line answers and hands the job over, the work line starts a
// task, the end of the task wakes it again, and the talk line replies.
// Each line has a mock model service of its own: in the first scenario both answer by script (how the talk line
// speaks and hands over is in the script);
// the later scenarios show how the work line gets things done, and there the talk line has the one that only relays
// (relayTalk).

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { it } from 'vitest'
import { buildFixturePackdata, pythonMissing } from './fixture-pack.ts'
import { P, R, installMockBase, stack, writePlanFixture } from './fixture-plan.ts'
import { encodePng, makeSchematic, sleep, tmpDir, waitFor } from './helpers.ts'
import { MockBridge } from './mock-bridge.ts'
import { MockLlm, imagesInRequest, isTalkLine, talkRelay } from './mock-llm.ts'

const BRAIN_ROOT = path.resolve(import.meta.dirname, '..')

interface Brain {
  child: ChildProcess
  output: () => string
  exited: Promise<number | null>
}

/**
 * The fake model of the talk line that only relays (talkRelay in mock-llm.ts). What the owner says it hands to the
 * work line unchanged, and what the work line sends it whispers to Steve.
 * These scenarios show how the work line gets things done; how the two lines exchange messages and how the talk line
 * speaks is in lines.test.ts and the first scenario below.
 */
function relayTalk(): MockLlm {
  const talk = new MockLlm()
  talk.fallback = talkRelay({ whisperTo: 'Steve' })
  return talk
}

/**
 * Adds the model service of the talk line to a config that is already written (left alone when it is there already).
 */
function useTalk(dataDir: string, talk: MockLlm): void {
  const file = path.join(dataDir, 'config.json')
  if (!fs.existsSync(file)) return
  const config = JSON.parse(fs.readFileSync(file, 'utf8'))
  if ((config.providers ?? []).some((p: { id: string }) => p.id === 'talk')) return
  config.providers = [...(config.providers ?? []), { id: 'talk', label: 'talk', kind: 'anthropic-messages', baseUrl: talk.anthropicBaseUrl, apiKey: 'k', models: [{ id: 't', name: 'talk-e2e', label: '' }] }]
  config.talkProviderId = 'talk'
  config.talkModelId = 't'
  fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 })
}

function startBrain(dataDir: string, bridge: MockBridge, opts: { packdata?: string; talk?: MockLlm } = {}): Brain {
  if (opts.talk) useTalk(dataDir, opts.talk)
  const env = { ...process.env }
  delete env.NODE_USE_ENV_PROXY
  const child = spawn(process.execPath, ['src/main.ts'], {
    cwd: BRAIN_ROOT,
    env: {
      ...env,
      AIPLAYER_DATA_DIR: dataDir,
      AIPLAYER_PANEL_HOST: '127.0.0.1',
      AIPLAYER_PANEL_PORT: '0',
      AIPLAYER_BRIDGE_HOST: '127.0.0.1',
      AIPLAYER_BRIDGE_PORT: String(bridge.port),
      AIPLAYER_BRIDGE_TOKEN: bridge.token,
      // brain/packdata on a development machine was made from the real modpack and mustn't get into the tests: unless
      // specified, point to a directory that doesn't exist
      AIPLAYER_PACKDATA: opts.packdata ?? path.join(dataDir, 'no-packdata'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout!.on('data', (d: Buffer) => (out += d.toString()))
  child.stderr!.on('data', (d: Buffer) => (out += d.toString()))
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))
  return { child, output: () => out, exited }
}

it('端到端：聊天 → 对话线应一声并交给干活线 → 干活线启动任务 → 任务结束再唤醒它 → 它的话由对话线说出去（两条线各用各的模型；中途把干活线的模型从 OpenAI 兼容换成 Anthropic 兼容）', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge()
  const llm = new MockLlm()
  // In this scenario the talk line answers by script too: what it says and hands over is visible
  const talk = new MockLlm()
  talk.fallback = () => ({ text: '' })
  await bridge.start()
  await llm.start()
  await talk.start()
  const brain = startBrain(tmp.dir, bridge)
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`

  // 1. The startup output has the panel address and the password generated at the first start
  const started = await waitFor('brain startup output', () => {
    const url = /panel address: (http:\/\/127\.0\.0\.1:\d+)\//.exec(brain.output())
    const pw = /generated the panel password: (\S+)/.exec(brain.output())
    return url && pw ? { origin: url[1]!, password: pw[1]! } : undefined
  }, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const { origin, password } = started

  // 2. Log in to the panel
  let cookie = ''
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${origin}/api${route}`, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const json: any = await res.json().catch(() => undefined)
    assert.equal(res.status, 200, `${method} ${route} → ${res.status} ${JSON.stringify(json)}${diag()}`)
    return { json, headers: res.headers }
  }
  cookie = (await call('POST', '/login', { password })).headers.getSetCookie()[0]!.split(';')[0]!

  // 3. The brain is already connected to the mock bridge
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.match(String(bridge.hellos[0]!.client), /^brain\//)

  // 4. Configure an OpenAI-compatible provider and test the connection; configure another one for the talk line and
  //    switch only the talk line to it; bring the bot online
  llm.enqueue({ text: 'pong' })
  const created = await call('POST', '/providers', { kind: 'openai-chat', label: '模拟 OpenAI', baseUrl: llm.openaiBaseUrl, apiKey: 'sk-e2e-openai-key-0001', model: 'gpt-e2e' })
  const test = await call('POST', '/providers/test', { id: created.json.provider.id, kind: 'openai-chat', label: '模拟 OpenAI', baseUrl: llm.openaiBaseUrl, apiKey: '', model: 'gpt-e2e' })
  assert.equal(test.json.ok, true)
  assert.equal(llm.requests[0]!.headers.authorization, 'Bearer sk-e2e-openai-key-0001')
  // Once the first provider is configured both lines use it; the talk line gets another one that answers faster
  assert.deepEqual(created.json.lines, { talk: { providerId: created.json.provider.id, modelId: created.json.provider.models[0].id }, work: { providerId: created.json.provider.id, modelId: created.json.provider.models[0].id }, helper: { providerId: '', modelId: '', followsTalk: true } })
  const forTalk = await call('POST', '/providers', { kind: 'anthropic-messages', label: '对话用的', baseUrl: talk.anthropicBaseUrl, apiKey: 'sk-ant-e2e-talk-key-0009', model: 'claude-talk' })
  await call('POST', '/models/use', { providerId: forTalk.json.provider.id, modelId: forTalk.json.provider.models[0].id, line: 'talk' })
  await call('POST', '/bot/spawn', {})
  assert.equal(bridge.bots.get('Alu')?.online, true)

  // 5. Someone in the game asks it to work: in one step the talk line answers and hands the job over; the work line
  //    starts the task
  talk.enqueue({ toolCalls: [{ name: 'say', input: { text: '好，我来平。' } }, { name: 'tell_worker', input: { text: '把 (0,0)-(15,15) 平到 y=64，挖出来的放 (20,64,0) 的箱子' } }] }, { text: '' })
  llm.enqueue({ toolCalls: [{ name: 'flatten_area', input: { x1: 0, z1: 0, x2: 15, z2: 15, y: 64, dropoff: [{ x: 20, y: 64, z: 0 }] } }] }, { text: '' })
  bridge.chat('Steve', 'Alu 把 0,0 到 15,15 这块平到 64')
  const startReq = await bridge.waitForRequest('task.start', () => true, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.deepEqual(startReq.params, {
    bot: 'Alu',
    task: { type: 'flatten', x1: 0, z1: 0, x2: 15, z2: 15, y: 64, dropoff: [{ x: 20, y: 64, z: 0 }], dig: false, climb: false, maxDrop: 3 },
    mode: 'replace',
  })
  await waitFor('first turns finished', () => llm.requests.length === 3 && talk.requests.length === 2, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.deepEqual(bridge.chatLog, [{ bot: 'Alu', message: '好，我来平。' }])
  // What the talk line sees is that chat message and the current state (with how the work line is doing); its list
  // has the tools for handing over jobs and none for flattening
  const talkTurn = talk.requests[0]!
  assert.equal(talkTurn.headers['x-api-key'], 'sk-ant-e2e-talk-key-0009')
  const talkSaw = JSON.stringify(talkTurn.body.messages.at(-1))
  assert.match(talkSaw, /Steve 说：Alu 把 0,0 到 15,15 这块平到 64/)
  assert.match(talkSaw, /干活线：空闲，没有在想（大脑启动以后它还没有做过事）；身体上没有它开的任务，也没有例程在跑。/)
  const talkTools = (talkTurn.body.tools as { name: string }[]).map((x) => x.name)
  assert.ok(talkTools.includes('tell_worker') && talkTools.includes('find_recipes') && !talkTools.includes('flatten_area') && talkTools.includes('say'), talkTools.join(' '))
  // The first thing the work line sees is the job handed over (a sentence by the talk line, and the owner's original
  // words) and the current state; its list has flattening and nothing for speaking to players
  const firstTurn = llm.requests[1]!
  assert.equal(firstTurn.api, 'openai')
  const firstUser = firstTurn.body.messages.at(-1)
  assert.match(firstUser.content, /对话线交给你的（这一句是它写的）：把 \(0,0\)-\(15,15\) 平到 y=64，挖出来的放 \(20,64,0\) 的箱子/)
  assert.match(firstUser.content, /Steve 说：Alu 把 0,0 到 15,15 这块平到 64/)
  assert.match(firstUser.content, /Alu: online in overworld/)
  const workTools = (firstTurn.body.tools as { function: { name: string } }[]).map((x) => x.function.name)
  assert.ok(workTools.includes('flatten_area') && workTools.includes('report') && !workTools.includes('say') && !workTools.includes('whisper') && !workTools.includes('tell_worker'), workTools.join(' '))
  // The task is running, and the model wasn't called again
  assert.equal(bridge.bots.get('Alu')?.task?.type, 'flatten')

  // 6. While the task is running, switch the work line's model to the Anthropic-compatible one on the panel (leaving
  //    the talk line's alone)
  const second = await call('POST', '/providers', { kind: 'anthropic-messages', label: '模拟 Anthropic', baseUrl: llm.anthropicBaseUrl, apiKey: 'sk-ant-e2e-key-0002', model: 'claude-e2e' })
  await call('POST', '/models/use', { providerId: second.json.provider.id, modelId: second.json.provider.models[0].id, line: 'work' })

  // 7. The task ends → only the work line is woken → it reports (background only), stops and leaves a sentence → that
  //    sentence wakes the talk line, which speaks in the game
  llm.enqueue({ thinking: { thinking: '任务完成了，告诉对话线。', signature: 'sig-e2e' }, toolCalls: [{ name: 'report', input: { text: '平好了：挖了 37 格、填了 4 格。' } }] }, { text: '都做完了。' })
  talk.enqueue({ toolCalls: [{ name: 'say', input: { text: '平好了。' } }] }, { text: '' })
  bridge.finishTask('Alu', { result: { dug: 37, placed: 4, skipped: [] } })
  await waitFor('bot reported back', () => bridge.chatLog.length === 2, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.deepEqual(bridge.chatLog[1], { bot: 'Alu', message: '平好了。' })
  await waitFor('second turn finished', () => llm.requests.length === 5, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))

  const wake = llm.requests[3]!
  assert.equal(wake.api, 'anthropic')
  assert.equal(wake.headers['x-api-key'], 'sk-ant-e2e-key-0002')
  const wakeText = JSON.stringify(wake.body.messages.at(-1))
  assert.match(wakeText, /任务 t1（flatten）完成了/)
  assert.match(wakeText, /\\"dug\\":37/)
  // The previous turn's tool calls and results (produced on the OpenAI side) were translated into Anthropic's format
  // and carried over
  const earlier = JSON.stringify(wake.body.messages)
  assert.match(earlier, /"type":"tool_use","id":"[^"]+","name":"flatten_area"/)
  assert.match(earlier, /"type":"tool_result"/)
  // The tool loop with thinking: the thinking block is sent back unchanged in the next request
  const followUp = llm.requests[4]!.body.messages.at(-2)
  assert.deepEqual(followUp.content[0], { type: 'thinking', thinking: '任务完成了，告诉对话线。', signature: 'sig-e2e' })
  // The talk line was woken by what the work line left when it stopped, with the report in the background; the end of
  // the task itself didn't reach it; it kept using the API of its own model throughout
  await waitFor('the talk line finished', () => talk.requests.length === 4, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const reported = JSON.parse(JSON.stringify(talk.requests[2]!.body.messages.at(-1).content.map((b: { text?: string }) => b.text ?? '').join('\n'))) as string
  assert.match(reported, /干活线停下来了（身体上没有它开的任务，也没有例程在跑），它留下的话：都做完了。/)
  assert.match(reported.split('[最近发生的事')[1] ?? '', /干活线汇报：平好了：挖了 37 格、填了 4 格。/)
  assert.equal(talk.requests.some((r) => /任务 t1（flatten）完成了/.test(JSON.stringify(r.body.messages))), false)
  assert.ok(talk.requests.every((r) => r.api === 'anthropic' && r.body.model === 'claude-talk'))

  // 8. The whole course is visible on the panel (each entry with the line it belongs to), and each exchange between
  //    the lines is a relay; usage is accounted for (1 connection test + 4 of the work line + 4 of the talk line)
  type LogEntry = { kind: string; who?: string; text: string; agent?: string; relay?: { type: string; from: string; to: string; quotes?: number } }
  const fetchLog = async (): Promise<LogEntry[]> => (await call('GET', '/log')).json.entries
  // The brain logs a chat message only after sending it: wait until it is logged
  let log = await fetchLog()
  for (let i = 0; i < 100 && !log.some((e) => e.kind === 'say' && e.text === '平好了。'); i++) {
    await sleep(20)
    log = await fetchLog()
  }
  const seen = (kind: string, agent: string, re: RegExp) => assert.ok(log.some((e) => e.kind === kind && e.agent === agent && re.test(`${e.who ?? ''} ${e.text}`)), `log has ${kind} of ${agent} ${re}${diag()}`)
  seen('chat', 'talk', /Steve Alu 把 0,0 到 15,15/)
  seen('say', 'talk', /好，我来平。/)
  seen('tool_call', 'work', /flatten_area/)
  seen('tool_result', 'work', /Task t1 \(flatten\) started/)
  seen('event', 'work', /任务 t1（flatten）完成了/)
  seen('say', 'talk', /平好了。/)
  assert.deepEqual(log.filter((e) => e.kind === 'relay').map((e) => [e.agent, e.relay]), [
    ['talk', { type: 'tell', from: 'talk', to: 'work', quotes: 1 }],
    ['work', { type: 'report', from: 'work', to: 'talk' }],
    ['work', { type: 'result', from: 'work', to: 'talk' }],
  ])
  const overview = (await call('GET', '/overview')).json
  assert.equal(overview.usage.today.calls, 9)
  assert.deepEqual([overview.provider.kind, overview.lineModels.talk.label], ['anthropic-messages', '对话用的'])
  assert.deepEqual([overview.agent.lastCall.ok, overview.talk.lastCall.ok], [true, true])
  assert.equal(JSON.stringify(overview).includes('sk-ant-e2e-key-0002'), false)
  assert.equal(JSON.stringify(overview).includes('sk-ant-e2e-talk-key-0009'), false)

  // 9. The game server restarts: the bot comes back by itself (that is how the mod behaves). The brain reconnects,
  //    catches up on the events after the restart and doesn't spawn it again
  const spawnsBefore = bridge.requestsOf('bot.spawn').length
  const oldEpoch = bridge.epoch
  bridge.restart()
  await waitFor('brain reconnected after the server restart', () => bridge.hellos.length === 2 && bridge.connectedClients === 1, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.equal(bridge.hellos[1]!.serverEpoch, oldEpoch)
  const logHas = async (re: RegExp) => ((await call('GET', '/log')).json.entries as { text: string }[]).some((e) => re.test(e.text))
  const untilLogged = async (what: string, re: RegExp) => {
    for (let i = 0; i < 100; i++) {
      if (await logHas(re)) return
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.fail(`brain never logged: ${what}${diag()}`)
  }
  // bot.spawned after the restart happened before the brain reconnected and arrives by being replayed
  await untilLogged('the replayed spawn event', /你上线了/)
  assert.equal(bridge.requestsOf('bot.spawn').length, spawnsBefore, 'the bot came back by itself; the brain must not spawn it again')

  // A server restart doesn't count as "taken offline": the choice on the panel is still "online"
  assert.equal((await call('GET', '/bot')).json.bot.wantOnline, true)

  // 9b. The bot is kicked: the choice becomes "offline", and after that reconnecting (even when the server restarts)
  // doesn't bring it back until someone clicks "Go online" on the panel
  bridge.kick('Alu', 'Kicked by an operator.')
  await untilLogged('the kick', /Alu 被弄下线了（Kicked by an operator\.）。它会一直保持下线/)
  assert.equal((await call('GET', '/bot')).json.bot.wantOnline, false)
  bridge.restart()
  await waitFor('brain reconnected again', () => bridge.hellos.length === 3 && bridge.connectedClients === 1, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(bridge.bots.get('Alu')?.online, false, 'a kicked bot stays offline')
  assert.equal(bridge.requestsOf('bot.spawn').length, spawnsBefore, 'the brain does not bring a kicked bot back by itself')
  // The owner clicks "Go online" on the panel
  await call('POST', '/bot/spawn', {})
  assert.equal(bridge.bots.get('Alu')?.online, true)
  assert.equal(bridge.requestsOf('bot.spawn').length, spawnsBefore + 1)
  assert.equal((await call('GET', '/bot')).json.bot.wantOnline, true)
  await untilLogged('the spawn event after the owner brought it back', /在面板上让 Alu 上线了/)

  // 10. A normal exit: the data is on disk with tightened permissions
  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
  assert.equal(fs.statSync(tmp.dir).mode & 0o777, 0o700)
  for (const name of ['config.json', 'history.json', 'talk-history.json', 'usage.json', 'bridge-state.json', 'agent-state.json', 'talk-state.json', 'lines-state.json', 'chat-log.json']) {
    assert.equal(fs.statSync(path.join(tmp.dir, name)).mode & 0o777, 0o600, name)
  }
  // Each line's history is stored separately: two turns for the work line (taking the job, the task ending) and two
  // for the talk line (the owner speaking, the work line reporting); turn numbers don't repeat
  const history = JSON.parse(fs.readFileSync(path.join(tmp.dir, 'history.json'), 'utf8'))
  const talkHistory = JSON.parse(fs.readFileSync(path.join(tmp.dir, 'talk-history.json'), 'utf8'))
  assert.deepEqual([history.turns.length, talkHistory.turns.length], [2, 2])
  assert.equal(new Set([...history.turns, ...talkHistory.turns].map((x: { id: number }) => x.id)).size, 4)
  assert.equal(JSON.stringify(talkHistory).includes('flatten_area'), false)
  // The chat log has what the owner said and what it said itself
  const chatLines = JSON.parse(fs.readFileSync(path.join(tmp.dir, 'chat-log.json'), 'utf8')) as { kind: string; who: string; text: string }[]
  assert.deepEqual(chatLines.map((l) => [l.kind, l.who, l.text]), [['chat', 'Steve', 'Alu 把 0,0 到 15,15 这块平到 64'], ['said', 'Alu', '好，我来平。'], ['said', 'Alu', '平好了。']])
  const resume = JSON.parse(fs.readFileSync(path.join(tmp.dir, 'bridge-state.json'), 'utf8'))
  assert.equal(resume.serverEpoch, bridge.epoch)
  assert.equal(resume.lastSeq, bridge.seq)
})

it('端到端：大脑进程重启后，重启期间结束的任务照样把它叫醒', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
  await bridge.start()
  await llm.start()
  await talk.start()
  // Write a finished config directly: a usable model service
  fs.writeFileSync(
    path.join(tmp.dir, 'config.json'),
    JSON.stringify({
      panel: { password: 'preset-password-for-e2e' },
      providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }],
      activeProviderId: 'mock',
    }),
    { mode: 0o600 },
  )
  let brain = startBrain(tmp.dir, bridge, { talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))

  llm.enqueue({ toolCalls: [{ name: 'go_to', input: { x: 30, y: 64, z: 30 } }] }, { text: '' })
  bridge.whisper('Alu', 'Steve', '到 30 64 30 来')
  await bridge.waitForRequest('task.start', () => true, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await waitFor('first turn finished', () => llm.requests.length === 2, 10_000)

  // Stop the brain; a task fails while it is away
  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
  bridge.finishTask('Alu', { error: { code: 'unreachable', message: 'no path to 30,64,30' } })

  // Start again: resuming brings back the missed event, and the model is woken to deal with the failure
  llm.enqueue({ text: '过不去，路被挡住了。' })
  brain = startBrain(tmp.dir, bridge, { talk })
  await waitFor('brain told Steve', () => bridge.commandLog.length === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.deepEqual(bridge.commandLog[0], { bot: 'Alu', command: 'tell Steve 过不去，路被挡住了。' })
  assert.match(JSON.stringify(llm.requests[2]!.body.messages.at(-1)), /任务 t1（goto）失败了：unreachable/)
  // The second handshake has the resume position that was saved
  assert.equal(bridge.hellos[1]!.serverEpoch, bridge.epoch)
  assert.equal(typeof bridge.hellos[1]!.lastSeq, 'number')

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：主人在面板上传图纸 → 叫它照着盖 → 先对比（库函数，写一行程序调）再动手 → 材料不够时它被叫醒，看到每种还缺多少', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(
    path.join(tmp.dir, 'config.json'),
    JSON.stringify({
      panel: { password: 'preset-password-for-e2e' },
      providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }],
      activeProviderId: 'mock',
    }),
    { mode: 0o600 },
  )
  const brain = startBrain(tmp.dir, bridge, { talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  const origin = await waitFor('panel address', () => /panel address: (http:\/\/127\.0\.0\.1:\d+)\//.exec(brain.output())?.[1], 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))

  // 1. The owner logs in to the panel and uploads a blueprint on the "Blueprints" page: a 4×3×4 stone brick hut (a
  //    floor and two layers of wall) with a chest inside
  let cookie = ''
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${origin}/api${route}`, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, json: (await res.json().catch(() => undefined)) as any, headers: res.headers }
  }
  cookie = (await call('POST', '/login', { password: 'preset-password-for-e2e' })).headers.getSetCookie()[0]!.split(';')[0]!
  const cabin = makeSchematic({ width: 4, height: 3, length: 4 }, (x, y, z) => {
    if (x === 1 && y === 1 && z === 1) return ['minecraft:chest', 3]
    return y === 0 || x === 0 || x === 3 || z === 0 || z === 3 ? 'minecraft:stonebrick' : undefined
  })
  const notAPlan = await call('POST', '/blueprints', { name: 'notes.schematic', data: Buffer.from('just some text').toString('base64') })
  assert.equal(notAPlan.status, 400)
  assert.match(notAPlan.json.error.message, /not a \.schematic file/)
  const uploaded = await call('POST', '/blueprints', { name: 'cabin.schematic', data: cabin.toString('base64') })
  assert.equal(uploaded.status, 200, `${JSON.stringify(uploaded.json)}${diag()}`)
  assert.deepEqual(uploaded.json.saved, { name: 'cabin', size: { x: 4, y: 3, z: 4 }, blocks: 41 })
  assert.ok((await call('GET', '/blueprints')).json.blueprints.some((b: { name: string }) => b.name === 'cabin'))

  // 2. The chest has only 25 stone bricks, and the hut takes 40
  const chest = bridge.containers[0]!
  chest.items.push({ id: 'minecraft:stonebrick', meta: 0, count: 25, name: 'Stone Bricks' })
  const supply = [{ x: chest.x, y: chest.y, z: chest.z }]

  // 3. The owner asks it to build: it compares first (check_blueprint is a library function, called with a one-line
  //    program), then starts the task
  llm.enqueue(
    { toolCalls: [{ name: 'run_program', input: { code: 'return (await tool("check_blueprint", { name: "cabin", x: 30, y: 65, z: 30 })).text' } }] },
    { toolCalls: [{ name: 'build_blueprint', input: { name: 'cabin', x: 30, y: 65, z: 30, supply } }] },
    { text: '' },
  )
  bridge.whisper('Alu', 'Steve', '照 cabin 那张图纸在 30 65 30 盖，石砖在你旁边的箱子里')
  const startReq = await bridge.waitForRequest('task.start', () => true, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.deepEqual(startReq.params, { bot: 'Alu', task: { type: 'blueprint', name: 'cabin', x: 30, y: 65, z: 30, supply, dig: false, climb: false, maxDrop: 3 }, mode: 'replace' })
  await waitFor('first turn finished', () => llm.requests.length === 3, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  // The comparison: 40 stone bricks needed and none carried; the chest has to be placed by a person
  const checked = JSON.stringify(llm.requests[1]!.body.messages.at(-1))
  assert.match(checked, /- toPlace: 40 empty spots you can fill/)
  assert.match(checked, /- 40× minecraft:stonebrick \\"Stonebrick\\" \(you carry 0\)/)
  assert.match(checked, /- 1× minecraft:chest\/3 \\"Chest\\" \(it holds contents or settings\)/)

  // 4. Having done what it can, the task fails with no_material: it is woken, sees what is missing and tells the
  //    owner
  llm.enqueue({ text: '还差 15 块石砖，箱子得你自己放。' })
  bridge.completeTask('Alu')
  await waitFor('brain told Steve', () => bridge.commandLog.length === 1, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const woken = JSON.stringify(llm.requests[3]!.body.messages.at(-1))
  assert.match(woken, /任务 t1（blueprint）失败了：no_material — 15 blocks were left unplaced for want of material/)
  assert.match(woken, /missing \(left unplaced for want of material\): 15× minecraft:stonebrick/)
  assert.match(woken, /removed 0, placed 25, freeSlots \d+/)
  assert.match(woken, /now \(the world compared with the blueprint\): cells 41, done 25, toPlace 15, byHand 1, blocked 0, extra 0/)
  assert.match(woken, /byHandBlocks \(a player has to place them\): 1× minecraft:chest\/3/)

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：主人只给目标（做一个 Copter Blades）→ 它查物品、查配方、找库存、取料、合成 → 做成后告诉主人', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(
    path.join(tmp.dir, 'config.json'),
    JSON.stringify({
      providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }],
      activeProviderId: 'mock',
    }),
    { mode: 0o600 },
  )
  const brain = startBrain(tmp.dir, bridge, { talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  /** The last message the model sees in the n-th request (tool results or events), as JSON text. */
  const seen = (n: number) => JSON.stringify(llm.requests[n]!.body.messages.at(-1))
  const chest = bridge.containers[0]!
  const at = { x: chest.x, y: chest.y, z: chest.z }
  const blades = { id: 'adventurebackpack:backpackComponent', meta: 6 }

  // 1. In one turn: find the item → look at the recipe → find stock → queue fetching and crafting
  llm.enqueue(
    { toolCalls: [{ name: 'find_item', input: { query: 'copter blades' } }] },
    { toolCalls: [{ name: 'find_recipes', input: blades }] },
    { toolCalls: [{ name: 'find_in_storage', input: { items: [{ id: 'IC2:itemRecipePart', meta: 12 }, { ore: 'screwSteel' }, { ore: 'craftingToolScrewdriver' }] } }] },
    {
      toolCalls: [
        {
          name: 'withdraw_items',
          input: {
            container: at,
            items: [
              { id: 'IC2:itemRecipePart', meta: 12, count: 4 },
              { id: 'gregtech:gt.metaitem.01', meta: 27305, count: 3 },
              { id: 'gregtech:gt.metatool.01', meta: 22, count: 1 },
            ],
          },
        },
        { name: 'craft_item', input: { ...blades, queue: true } },
      ],
    },
    { text: '' },
  )
  bridge.whisper('Alu', 'Steve', '做一个直升机桨叶')
  await waitFor('goal turn finished', () => llm.requests.length === 5, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.match(seen(1), /adventurebackpack:backpackComponent\/6 \\"Copter Blades\\": recipes: 1 crafting/)
  assert.match(seen(2), /recipe 0: gives 1, 3x3 grid/)
  assert.match(seen(2), /4× IC2:itemRecipePart\/12 \\"Shaft \(Refined Iron\)\\", you carry 0/)
  assert.match(seen(2), /3× any screwSteel \(ore name; e\.g\. gregtech:gt\.metaitem\.01\/27305 \\"Steel Screw\\"\), you carry 0/)
  assert.match(seen(2), /1× any craftingToolScrewdriver \(ore name; e\.g\. gregtech:gt\.metatool\.01\/22 \\"Screwdriver\\"\) \[tool: /)
  assert.match(seen(3), /IC2:itemRecipePart\/12: 8 in total\\n  - \(12,64,-4\) Chest: 8/)
  assert.match(seen(3), /any screwSteel \(ore name\): 16 in total\\n  - \(12,64,-4\) Chest: 16 \(16× gregtech:gt\.metaitem\.01\/27305 \\"Steel Screw\\"\)/)
  assert.deepEqual(
    bridge.requestsOf('task.start').map((p) => [(p.task as { type: string }).type, p.mode]),
    [
      ['withdraw', 'replace'],
      ['craft', 'append'],
    ],
  )

  // 2. Crafting comes right after the fetch (a 3x3 recipe, with a crafting table next to it). The fetch ends while it
  //    is still in this step:
  //    the message follows this step's tool results, so it sees it within this turn and no other turn is started for
  //    it
  assert.match(seen(4), /需要你处理的事（你做上一步的时候新到的）[^"]*任务 t1（withdraw）完成了。 结果：\{\\"moved\\":8\}/)
  assert.equal(bridge.bots.get('Alu')?.task?.type, 'craft')

  // 3. The crafting is done: it is woken, sees what was made and tells the owner
  llm.enqueue({ text: '桨叶做好了。' })
  bridge.completeTask('Alu')
  await waitFor('brain told Steve', () => bridge.commandLog.length === 1, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.match(seen(5), /任务 t2（craft）完成了。 结果：crafted 1× adventurebackpack:backpackComponent\/6 \\"Copter Blades\\", freeSlots \d+/)
  // The end of the fetch didn't wake it again: it is "5 for the goal's turn + 1 for the turn when crafting was done"
  // in all (what it leaves when it stops is what the owner is told)
  await waitFor('the last turn finished', () => llm.requests.length >= 6, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await sleep(150)
  assert.equal(llm.requests.length, 6)
  // In the inventory: the product is there, the shafts and screws are used up, the screwdriver is still there
  const carried = (id: string, meta: number) => bridge.bots.get('Alu')!.inventory.filter((i) => i.id === id && i.meta === meta).reduce((n, i) => n + i.count, 0)
  assert.deepEqual(
    [carried(blades.id, 6), carried('IC2:itemRecipePart', 12), carried('gregtech:gt.metaitem.01', 27305), carried('gregtech:gt.metatool.01', 22)],
    [1, 0, 0, 1],
  )

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：大脑带着本地配方册启动，主人指着箱子说“做一个直升机桨叶” → 它用中文名找到物品、看到所有做法和附近做得了的、照配方的编号合成（摆法是大脑给身体的）→ 做成', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(path.join(tmp.dir, 'config.json'), JSON.stringify({ providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }], activeProviderId: 'mock' }), { mode: 0o600 })
  // A small recipe book: the blade is made by hand in a 3×3 (four shafts, three "any screwSteel", one screwdriver),
  // the same recipe as on the mock server
  const packdata = path.join(tmp.dir, 'packdata')
  fs.mkdirSync(packdata)
  const GT = 'gregtech:gt.metaitem.01'
  fs.writeFileSync(
    path.join(packdata, 'items.jsonl'),
    [
      { id: 'adventurebackpack:backpackComponent', meta: 6, name: '直升机桨叶', en: 'Copter Blades' },
      { id: 'IC2:itemRecipePart', meta: 12, name: '精炼铁柄', en: 'Shaft (Refined Iron)' },
      { id: GT, meta: 27305, name: '钢螺丝', en: 'Steel Screw', ores: ['screwSteel'] },
      { id: 'gregtech:gt.metatool.01', meta: 22, name: '螺丝刀', en: 'Screwdriver', ores: ['craftingToolScrewdriver'] },
      { id: 'minecraft:chest', meta: 0, name: '箱子', en: 'Chest' },
    ]
      .map((i) => JSON.stringify(i))
      .join('\n'),
  )
  fs.writeFileSync(path.join(packdata, 'handlers.json'), JSON.stringify([{ key: 'codechicken.nei.recipe.ShapedRecipeHandler', name: '有序合成', grid: true, machines: [], recipes: 1, read: 'all' }]))
  const shaft = (g: number) => ({ id: 'IC2:itemRecipePart', meta: 12, n: 1, g })
  const screw = (g: number) => ({ ore: 'screwSteel', n: 1, g, any: [[GT, 27305]], more: 0 })
  fs.writeFileSync(
    path.join(packdata, 'recipes.jsonl'),
    `${JSON.stringify({ h: 'codechicken.nei.recipe.ShapedRecipeHandler', in: [shaft(0), screw(1), shaft(2), screw(3), screw(5), shaft(6), { ore: 'craftingToolScrewdriver', n: 1, g: 7, any: [['gregtech:gt.metatool.01', 22]], more: 0 }, shaft(8)], out: [{ id: 'adventurebackpack:backpackComponent', meta: 6, n: 1 }] })}\n`,
  )
  const brain = startBrain(tmp.dir, bridge, { packdata, talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.match(brain.output(), /\[packdata\] Recipe book: 1 recipe, 1 recipe page,/)
  /** The text of the last message the model sees in the n-th request. */
  const seen = (n: number): string => {
    const last = llm.requests[n]!.body.messages.at(-1)
    return (last.content as { type: string; text?: string; content?: unknown }[]).map((b) => (typeof b.text === 'string' ? b.text : typeof b.content === 'string' ? b.content : JSON.stringify(b.content))).join('\n')
  }
  const chest = bridge.containers[0]!
  const at = { x: chest.x, y: chest.y, z: chest.z }

  // 1. In one turn: find the item → look up how it is made → fetch → craft (the last two queued)
  llm.enqueue(
    { toolCalls: [{ name: 'find_item', input: { query: '直升机桨叶' } }] },
    { toolCalls: [{ name: 'find_recipes', input: { id: 'adventurebackpack:backpackComponent', meta: 6 } }] },
    {
      toolCalls: [
        { name: 'withdraw_items', input: { container: at, items: [{ id: 'IC2:itemRecipePart', meta: 12, count: 4 }, { id: GT, meta: 27305, count: 3 }, { id: 'gregtech:gt.metatool.01', count: 1 }] } },
        { name: 'craft_item', input: { recipe: 0, queue: true } },
      ],
    },
    { text: '' },
  )
  bridge.whisper('Alu', 'Steve', '做一个直升机桨叶')
  await waitFor('first turn finished', () => llm.requests.length === 4, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  // What the owner pointed at while speaking: given by the body and put into a line below the sentence (the chest is
  // named by its display name in the item table)
  assert.match(seen(0), /Steve 私聊你：做一个直升机桨叶\n {6}（Steve 站在 \(12,64,3\) 面朝北，指着 箱子 \(12,64,-4\)［容器］；面前还有：Oak Drawers 1x2 \(14,64,-4\)［抽屉］）/)
  // Finding the item: read from the local item table, without asking the server
  assert.equal(seen(1), '"直升机桨叶" matches 1 item(s), most alike first.\n- 直升机桨叶 [adventurebackpack:backpackComponent/6]: 1 recipe(s) make it; used in none')
  assert.equal(bridge.requestsOf('item.search').length + bridge.requestsOf('recipe.find').length, 0)
  // How it is made: the recipe in the recipe book, with a crafting table nearby
  assert.deepEqual(seen(2).split('\n').slice(0, 3), [
    "直升机桨叶 [adventurebackpack:backpackComponent/6] can be made 1 way(s), 1 recipe(s) in all. Listed by way of making, in the recipe book's order; what stands in your base for each way is stated, nothing is ranked or recommended:",
    '1. 有序合成 — 1 recipe(s); CAN CRAFT NOW (needs a crafting table, the nearest 2 block(s) from here; craft_item walks to the nearest one by itself); uses hand tools (may wear out or be consumed)',
    '   #0: 4× 精炼铁柄 [IC2:itemRecipePart/12] + 3× any screwSteel (e.g. 钢螺丝 [gregtech:gt.metaitem.01/27305]); needs tool any craftingToolScrewdriver (e.g. 螺丝刀 [gregtech:gt.metatool.01/22]) (may wear out or be consumed) → 1× 直升机桨叶 — needs a crafting table (3x3)',
  ])
  // The crafting task: the layout is given by the brain from the recipe book, and the server isn't left to find a
  // recipe itself
  const craft = bridge.requestsOf('task.start').map((r) => r.task as Record<string, unknown>).find((task) => task.type === 'craft')!
  const S = { id: 'IC2:itemRecipePart', meta: 12 }
  const W = { ore: 'screwSteel' }
  assert.deepEqual(craft, { type: 'craft', grid: [S, W, S, W, null, W, S, { ore: 'craftingToolScrewdriver' }, S], gives: { id: 'adventurebackpack:backpackComponent', meta: 6, count: 1 }, rounds: 1 })

  // 2. Crafting comes right after the fetch (which the mock body does at once): the message that the fetch ended
  //    follows this step's tool results and is seen within this turn
  assert.equal(bridge.requestsOf('task.start').length, 2)
  await waitFor('the goal turn finished', () => llm.requests.length === 4, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.match(seen(3), /需要你处理的事（你做上一步的时候新到的）[\s\S]*任务 t1（withdraw）完成了。 结果：\{"moved":8\}/)
  assert.equal(bridge.bots.get('Alu')?.task?.type, 'craft', `the craft task is running after the withdraw${diag()}`)

  // 3. The crafting is done: it is woken, and things in the result have their display names
  llm.enqueue({ text: '直升机桨叶做好了。' })
  bridge.completeTask('Alu')
  await waitFor('told the owner', () => bridge.commandLog.some((c) => c.command.includes('直升机桨叶做好了')), 10_000).catch((e) => assert.fail(`${e.message}\n${llm.requests.map((_, n) => seen(n)).join('\n---\n')}${diag()}`))
  const ended = llm.requests.map((_, n) => seen(n)).find((text) => /（craft）完成了/.test(text))!
  assert.match(ended, /crafted 1× adventurebackpack:backpackComponent\/6 "直升机桨叶"/)
  // There really is one more in the inventory; the shafts and screws were used, and the screwdriver is still there
  const inventory = bridge.bots.get('Alu')!.inventory
  const count = (id: string, meta: number) => inventory.filter((i) => i.id === id && i.meta === meta).reduce((n, i) => n + i.count, 0)
  assert.deepEqual([count('adventurebackpack:backpackComponent', 6), count('IC2:itemRecipePart', 12), count(GT, 27305), count('gregtech:gt.metatool.01', 22)], [1, 0, 0, 1])

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：主人在面板写了一本手册，然后问“任务书下一步做什么” → 它先翻手册再查任务书（本地没有资料，问的是服务器）→ 把能做的任务告诉主人', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(
    path.join(tmp.dir, 'config.json'),
    JSON.stringify({
      panel: { password: 'preset-password-for-e2e' },
      providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }],
      activeProviderId: 'mock',
    }),
    { mode: 0o600 },
  )
  const brain = startBrain(tmp.dir, bridge, { talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  const origin = await waitFor('panel address', () => /panel address: (http:\/\/127\.0\.0\.1:\d+)\//.exec(brain.output())?.[1], 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))

  // 1. The panel's "Manuals" page: the default manuals are all there; the owner writes a new one
  let cookie = ''
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${origin}/api${route}`, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, json: (await res.json().catch(() => undefined)) as any, headers: res.headers }
  }
  cookie = (await call('POST', '/login', { password: 'preset-password-for-e2e' })).headers.getSetCookie()[0]!.split(';')[0]!
  const shipped = (await call('GET', '/manuals')).json.manuals.map((m: { name: string }) => m.name)
  for (const name of ['blueprint', 'crafting', 'containers', 'terrain', 'travel', 'quests']) assert.ok(shipped.includes(name), `the panel shows the default manual ${name}${diag()}`)
  const saved = await call('PUT', '/manuals', { name: '基地布局', summary: '要在基地里找仓库、机器、工作台时看。', body: '仓库在 (12,64,-4) 那一排箱子。' })
  assert.equal(saved.status, 200, JSON.stringify(saved.json))
  // It is in the data directory
  assert.equal(fs.readFileSync(path.join(tmp.dir, 'manuals', '基地布局.md'), 'utf8'), '要在基地里找仓库、机器、工作台时看。\n\n仓库在 (12,64,-4) 那一排箱子。\n')

  // 2. The owner asks what to do next: it reads the quest book manual first, then looks up the quests available to
  //    him now, reads the details of one of them and answers
  llm.enqueue(
    { toolCalls: [{ name: 'read_manual', input: { name: 'quests' } }] },
    { toolCalls: [{ name: 'find_quests', input: { state: 'available' } }] },
    { toolCalls: [{ name: 'get_quest', input: { id: '4a' } }] },
    { text: '能做的有 3 个，最近的是做个直升机背包交任务。' },
  )
  bridge.whisper('Alu', 'Steve', '任务书下一步做什么')
  await waitFor('brain told Steve', () => bridge.commandLog.length === 1, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await waitFor('turn finished', () => llm.requests.length === 4, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const seen = (n: number) => JSON.stringify(llm.requests[n]!.body.messages.at(-1))

  // The prompt has only the table of manuals: the default ones and the one the owner just wrote; the bodies weren't
  // put in
  const system = JSON.stringify(llm.requests[0]!.body.system)
  assert.match(system, /# 手册/)
  assert.match(system, /- quests：[^\\]+/)
  assert.match(system, /- 基地布局（主人写的）：要在基地里找仓库、机器、工作台时看。/)
  assert.equal(system.includes('仓库在 (12,64,-4)'), false)
  assert.match(seen(0), /手册：这段对话里现在没有任何一本手册的内容/)
  // What it read is the whole quest book manual
  assert.match(seen(1), /Manual \\"quests\\": /)
  assert.match(seen(1), /任务书的内容你本地有一份中文的/)
  // This brain started without local packdata (the log says so), so the quest book is asked from the server
  assert.match(brain.output(), /\[packdata\] No packdata \([^)]*no-packdata does not exist\): the quest book is asked of the server/)
  // No owner list is set: the progress looked at is that of whoever just spoke with it
  assert.deepEqual(bridge.requestsOf('quest.search'), [{ state: 'available', player: 'Steve' }])
  assert.match(seen(2), /3 quest\(s\) match \(state available\) for Steve:/)
  assert.match(seen(2), /- 43 \\"Wired, Weird\?!\\" \[Tier 0\.5 - Steam\]: available/)
  assert.match(seen(2), /- 4a \\"Take to the Skies\\" \[Tier 0\.5 - Steam\]: available/)
  assert.equal(/Basic Crafting: Motors/.test(seen(2)), false, 'a locked quest is not listed as available')
  assert.deepEqual(bridge.requestsOf('quest.get'), [{ id: '4a', player: 'Steve' }])
  assert.match(seen(3), /Quest 4a \\"Take to the Skies\\", chapter \\"Tier 0\.5 - Steam\\"\. State for Steve: available/)
  assert.match(seen(3), /- task 1: retrieval, not done, the items are kept: 1× adventurebackpack:copterPack \\"Copter Pack\\"/)
  assert.match(seen(3), /- reward 1: item: 10× gregtech:gt\.metaitem\.01\/32000 \\"Copper Coin\\"/)
  assert.deepEqual(bridge.commandLog[0], { bot: 'Alu', command: 'tell Steve 能做的有 3 个，最近的是做个直升机背包交任务。' })

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it.skipIf(pythonMissing())('端到端：大脑带着本地任务书资料启动，主人问“任务书下一步做什么” → 它查的是本地的中文任务书，只向服务器问谁做完了哪些', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  // The data is made by the generator from a small client pack and is the same book as the one the mock bridge has
  // (Steve completed 1 and 2)
  const { packdata } = buildFixturePackdata(tmp.dir)
  const dataDir = path.join(tmp.dir, 'data')
  fs.mkdirSync(dataDir)
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }],
      activeProviderId: 'mock',
    }),
    { mode: 0o600 },
  )
  const brain = startBrain(dataDir, bridge, { packdata, talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.match(brain.output(), /\[packdata\] Quest book: 12 quests, 3 chapters \(from Fixture-client\.zip/, diag())

  llm.enqueue(
    { toolCalls: [{ name: 'find_quests', input: { state: 'available' } }] },
    { toolCalls: [{ name: 'get_quest', input: { id: '4a' } }] },
    { text: '能做的有 6 个，比如“飞向天空”：做个直升机背包。' },
  )
  bridge.whisper('Alu', 'Steve', '任务书下一步做什么')
  await waitFor('brain told Steve', () => bridge.commandLog.length === 1, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await waitFor('turn finished', () => llm.requests.length === 3, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const seen = (n: number) => JSON.stringify(llm.requests[n]!.body.messages.at(-1))

  // The 6 available ones follow from the prerequisites and from Steve having completed 1 and 2; quest and chapter
  // names are the local packdata's
  assert.match(seen(1), /6 quest\(s\) match \(state available\) for Steve:/)
  assert.match(seen(1), /- 43 \\"导线，奇怪？\\" \[第0\.5阶 - 蒸汽时代\] \(main\): available/)
  assert.equal(/基础制作：马达/.test(seen(1)), false, 'a locked quest is not listed as available')
  assert.match(seen(2), /Quest 4a \\"飞向天空\\" \(Take to the Skies\), chapters \\"游历四方……\\", \\"第0\.5阶 - 蒸汽时代\\"\. State for Steve: available/)
  assert.match(seen(2), /- task 1: retrieval, the items are kept: 1× adventurebackpack:copterPack \[not done\]/)
  assert.match(seen(2), /直升机背包能让你在基地上空悬停/)
  // The server was asked for the progress (once for two lookups) and for how this quest looks for Steve when viewing
  // its details (whether its tasks are completed); it was never asked for chapters or searches
  assert.deepEqual(bridge.requestsOf('quest.progress'), [{ player: 'Steve' }])
  assert.deepEqual(bridge.requests.map((r) => r.method).filter((m) => /^quest\.(lines|search|get)$/.test(m)), ['quest.get'])
  assert.deepEqual(bridge.requestsOf('quest.get'), [{ id: '4a', player: 'Steve' }])
  assert.deepEqual(bridge.commandLog[0], { bot: 'Alu', command: 'tell Steve 能做的有 6 个，比如“飞向天空”：做个直升机背包。' })

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：主人在面板传一张图，叫它做成像素画 → 它写程序出草稿、报给主人 → 主人同意后发布成图纸、对比、开工（它照旧习惯直接调了两个已经不在工具清单里的名字，照常执行）', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(
    path.join(tmp.dir, 'config.json'),
    JSON.stringify({
      panel: { password: 'preset-password-for-e2e' },
      providers: [{ id: 'mock', label: 'mock', kind: 'openai-chat', baseUrl: llm.openaiBaseUrl, apiKey: 'k', model: 'gpt-e2e' }],
      activeProviderId: 'mock',
    }),
    { mode: 0o600 },
  )
  const brain = startBrain(tmp.dir, bridge, { talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  const origin = await waitFor('panel address', () => /panel address: (http:\/\/127\.0\.0\.1:\d+)\//.exec(brain.output())?.[1], 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  let cookie = ''
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${origin}/api${route}`, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, json: (await res.json().catch(() => undefined)) as any, headers: res.headers }
  }
  cookie = (await call('POST', '/login', { password: 'preset-password-for-e2e' })).headers.getSetCookie()[0]!.split(';')[0]!

  // 1. On the panel's "Blueprints" page the owner uploads a small 3×3 image: a red heart (exactly the color of red
  //    wool), the rest transparent
  const R = [151, 52, 49, 255]
  const O = [0, 0, 0, 0]
  const heart = encodePng({ width: 3, height: 3, rgba: Buffer.from([R, O, R, R, R, R, O, R, O].flat()) })
  const uploaded = await call('POST', '/images', { name: 'heart', data: heart.toString('base64') })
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
  llm.enqueue(
    { toolCalls: [{ name: 'list_images', input: {} }] },
    { toolCalls: [{ name: 'run_program', input: { code: program } }] },
    { text: '画好了：3×3 的红心，要 6 块红色羊毛，立在 40 65 40。你去面板图纸页看看草稿，行我就盖。' },
  )
  bridge.whisper('Alu', 'Steve', '把我传的 heart 那张图做成像素画，竖着立起来')
  await waitFor('brain asked Steve', () => bridge.commandLog.length === 1, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await waitFor('first turn finished', () => llm.requests.length === 3, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const seen = (n: number) => JSON.stringify(llm.requests[n]!.body.messages.at(-1))
  // The prompt shows the way: design is in the table of manuals
  assert.match(JSON.stringify(llm.requests[0]!.body.messages[0]), /- design：[^\\]+/)
  // Neither name is in the tool list sent to it
  const offered = (llm.requests[0]!.body.tools as { function: { name: string } }[]).map((tool) => tool.function.name)
  assert.deepEqual([offered.includes('list_images'), offered.includes('check_blueprint'), offered.includes('list_designs'), offered.includes('build_blueprint')], [false, false, true, true])
  assert.match(seen(1), /1 image\(s\) \(name: width×height in pixels\):\\n- heart: 3×3/)
  assert.match(seen(2), /Saved draft \\"heart-art\\": 3×3×1 \(x east-west × y up × z north-south\), 6 block\(s\) of 1 kind\(s\)\./)
  assert.match(seen(2), /- 6× minecraft:wool\/14 \\"红色羊毛\\"/)
  // The preview is the whole picture seen from the south: like the image, two points at the top and a tip at the
  // bottom
  assert.match(seen(2), /z=0:\\nA\.A\\nAAA\\n\.A\./)
  // There is nothing in the game yet; the owner can see this draft on the panel
  assert.equal(bridge.requestsOf('blueprint.put').length, 0)
  assert.deepEqual((await call('GET', '/drafts')).json.drafts.map((d: { name: string }) => d.name), ['heart-art'])

  // 3. The owner agrees: publish as a blueprint → compare → start building
  llm.enqueue(
    { toolCalls: [{ name: 'publish_draft', input: { name: 'heart-art' } }] },
    { toolCalls: [{ name: 'check_blueprint', input: { name: 'heart-art', x: 40, y: 65, z: 40 } }] },
    { toolCalls: [{ name: 'build_blueprint', input: { name: 'heart-art', x: 40, y: 65, z: 40 } }] },
    { text: '' },
  )
  bridge.whisper('Alu', 'Steve', '可以，盖吧')
  const startReq = await bridge.waitForRequest('task.start', () => true, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.deepEqual(startReq.params, { bot: 'Alu', task: { type: 'blueprint', name: 'heart-art', x: 40, y: 65, z: 40, dig: false, climb: false, maxDrop: 3 }, mode: 'replace' })
  await waitFor('second turn finished', () => llm.requests.length === 7, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  // The blueprint the body received is, by its own reading, that very heart
  const blueprint = bridge.blueprints.get('heart-art')
  assert.ok(blueprint && !('error' in blueprint), diag())
  assert.deepEqual(blueprint.size, { x: 3, y: 3, z: 1 })
  assert.deepEqual(blueprint.kinds.map((k) => `${k.id}/${k.meta}`), ['minecraft:air/0', 'minecraft:wool/14'])
  // The bottom layer (y=0) is the tip, the top layer (y=2) the two points
  assert.deepEqual([...blueprint.cells], [0, 1, 0, 1, 1, 1, 1, 0, 1])
  assert.match(seen(4), /Published draft \\"heart-art\\" as blueprint \\"heart-art\\" on the server \(3×3×1, 6 blocks\)/)
  // The comparison: all 6 red wool still have to be placed
  assert.match(seen(5), /- 6× minecraft:wool\/14/)

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：它干活时往意见簿里记了一条 → 主人在面板上看得到，带着这一轮的原话、刚才的工具调用和两边的版本', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(
    path.join(tmp.dir, 'config.json'),
    JSON.stringify({
      panel: { password: 'preset-password-for-e2e' },
      providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'sk-e2e-anthropic-key-0002', model: 'claude-e2e' }],
      activeProviderId: 'mock',
    }),
    { mode: 0o600 },
  )
  const brain = startBrain(tmp.dir, bridge, { talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  const origin = await waitFor('panel address', () => /panel address: (http:\/\/127\.0\.0\.1:\d+)\//.exec(brain.output())?.[1], 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))

  llm.enqueue(
    { toolCalls: [{ name: 'list_containers', input: { radius: 8 } }] },
    {
      toolCalls: [
        {
          name: 'report_problem',
          input: { title: '看不出附魔书是什么附魔', category: 'missing_tool', goal: '把时运书拿给主人', problem: 'list_containers 只给物品 id', wish: '带上 NBT 摘要' },
        },
      ],
    },
    { text: '我分不出哪本是时运，你自己来拿一下' },
  )
  bridge.whisper('Alu', 'Steve', '把箱子里那本时运书给我')
  await waitFor('brain told Steve', () => bridge.commandLog.length === 1, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await waitFor('turn finished', () => llm.requests.length === 3, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))

  // The owner opens the panel: the navigation shows a 1, and the feedback book has this entry
  const res = await fetch(`${origin}/api/login`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ password: 'preset-password-for-e2e' }) })
  const cookie = res.headers.getSetCookie()[0]!.split(';')[0]!
  const get = async (route: string) => (await (await fetch(`${origin}/api${route}`, { headers: { cookie } })).json()) as any
  assert.deepEqual((await get('/overview')).feedback, { unread: 1 })
  const listed = await get('/feedback')
  assert.deepEqual(listed.reports.map((r: Record<string, unknown>) => [r.id, r.title, r.category, r.status]), [['f1', '看不出附魔书是什么附魔', 'missing_tool', 'new']])
  const report = await get('/feedback/view?id=f1')
  assert.deepEqual([report.goal, report.problem, report.wish], ['把时运书拿给主人', 'list_containers 只给物品 id', '带上 NBT 摘要'])
  assert.deepEqual([report.context.bot, report.context.brainVersion, report.context.modVersion], ['Alu', '0.1.0', 'v0.1.0-mock'])
  assert.match(report.context.instruction, /Steve 私聊你：把箱子里那本时运书给我/)
  assert.deepEqual(report.context.recentTools.map((c: { tool: string; input: string }) => [c.tool, c.input]), [['list_containers', '{"radius":8}']])
  // It is in the data directory, without the API key in it
  const saved = fs.readFileSync(path.join(tmp.dir, 'feedback.jsonl'), 'utf8')
  assert.match(saved, /看不出附魔书是什么附魔/)
  assert.equal(saved.includes('sk-e2e-anthropic-key-0002'), false)

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：两条线各用各的模型，主人在面板上只换了干活线的 → 不用重启，干活线下一轮用的就是新模型和它自己的设置，对话线的没动；日志里每一轮写着是哪条线、用的是哪个', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(
    path.join(tmp.dir, 'config.json'),
    JSON.stringify({
      version: 2,
      panel: { password: 'preset-password-for-e2e' },
      providers: [
        {
          id: 'mock',
          label: '模拟接口',
          kind: 'openai-chat',
          baseUrl: llm.openaiBaseUrl,
          apiKey: 'sk-e2e-switch-key-0003',
          models: [
            { id: 'fast', name: 'gpt-fast', maxOutputTokens: 1111 },
            { id: 'think', name: 'gpt-think', label: '思考版', maxOutputTokens: 2222, extraBody: { reasoning_effort: 'high' }, options: { maxTokensField: 'max_completion_tokens' } },
          ],
        },
      ],
      activeProviderId: 'mock',
      activeModelId: 'fast',
    }),
    { mode: 0o600 },
  )
  const brain = startBrain(tmp.dir, bridge, { talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  const origin = await waitFor('panel address', () => /panel address: (http:\/\/127\.0\.0\.1:\d+)\//.exec(brain.output())?.[1], 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  let cookie = ''
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${origin}/api${route}`, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, json: (await res.json().catch(() => undefined)) as any, headers: res.headers }
  }
  cookie = (await call('POST', '/login', { password: 'preset-password-for-e2e' })).headers.getSetCookie()[0]!.split(';')[0]!

  // 1. First turn: the talk line uses its own API (the one that only relays), the work line the chosen gpt-fast with
  //    its output limit
  llm.enqueue({ text: '在' })
  bridge.whisper('Alu', 'Steve', '在吗')
  await waitFor('first turn finished', () => llm.requests.length === 1, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.deepEqual([llm.requests[0]!.body.model, llm.requests[0]!.body.max_tokens, llm.requests[0]!.body.reasoning_effort], ['gpt-fast', 1111, undefined])
  await waitFor('the talk line passed the answer on', () => bridge.commandLog.length === 1, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))

  // 2. In the page header the owner switches the work line's model to the "thinking" one: everything that can be
  //    chosen is in the list; afterwards the overview has it for the work line, and the talk line's is unchanged
  const before = (await call('GET', '/overview')).json
  assert.deepEqual(before.models.map((m: { modelId: string; label: string }) => [m.modelId, m.label]), [['fast', 'gpt-fast'], ['think', '思考版'], ['t', 'talk-e2e']])
  assert.deepEqual([before.provider.modelId, before.lineModels.work.modelId, before.lineModels.talk.modelId], ['fast', 'fast', 't'])
  const switched = await call('POST', '/models/use', { providerId: 'mock', modelId: 'think', line: 'work' })
  assert.equal(switched.status, 200, JSON.stringify(switched.json))
  assert.deepEqual(switched.json.lines, { talk: { providerId: 'talk', modelId: 't' }, work: { providerId: 'mock', modelId: 'think' }, helper: { providerId: '', modelId: '', followsTalk: true } })
  const after = (await call('GET', '/overview')).json
  assert.deepEqual([after.provider.model, after.provider.modelLabel, after.lineModels.talk.model], ['gpt-think', '思考版', 'talk-e2e'])

  // 3. The brain wasn't restarted; the next turn's request uses the new model with its own settings (the name of the
  //    output limit field, the thinking parameters)
  llm.enqueue({ text: '还在' })
  bridge.whisper('Alu', 'Steve', '还在吗')
  await waitFor('second turn finished', () => llm.requests.length === 2, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const second = llm.requests[1]!.body
  assert.deepEqual([second.model, second.max_completion_tokens, second.max_tokens, second.reasoning_effort], ['gpt-think', 2222, undefined, 'high'])
  assert.equal(llm.requests[1]!.headers.authorization, 'Bearer sk-e2e-switch-key-0003')

  // The talk line used its own model throughout and never sent anything to the work line's API
  await waitFor('the talk line passed the second answer on', () => bridge.commandLog.length === 2, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.ok(talk.requests.length >= 4 && talk.requests.every((r) => r.body.model === 'talk-e2e'))
  assert.equal(llm.requests.length, 2)

  // 4. In the log each turn says which line it is and which model of which provider it used, and switching the model
  //    is recorded too
  const entries = (await call('GET', '/log')).json.entries as { kind: string; text: string; agent?: string }[]
  const log = entries.map((e) => e.text)
  const turnStart = (agent: string, re: RegExp) => assert.ok(entries.some((e) => e.kind === 'turn' && e.agent === agent && re.test(e.text)), `${agent} ${re}\n${log.join('\n')}`)
  turnStart('talk', /^第 \d+ 轮开始（talk \/ talk-e2e）：Steve 私聊你：在吗/)
  turnStart('work', /^第 \d+ 轮开始（模拟接口 \/ gpt-fast）：对话线交给你的（这一句是它写的）：在吗/)
  turnStart('work', /^第 \d+ 轮开始（模拟接口 \/ 思考版）：对话线交给你的（这一句是它写的）：还在吗/)
  turnStart('talk', /^第 \d+ 轮开始（talk \/ talk-e2e）：干活线停下来了（身体上没有它开的任务，也没有例程在跑），它留下的话：还在/)
  assert.ok(log.includes('在面板上把干活线的模型换成了 模拟接口 / 思考版，下一轮起生效。'))

  // 5. When adding a model, the API can be asked which ones it has: with the key that is stored
  llm.modelList = [{ id: 'gpt-think' }, { id: 'gpt-fast' }, { id: 'gpt-other' }]
  const remote = await call('POST', '/providers/remote-models', { id: 'mock' })
  assert.deepEqual(remote.json, { ok: true, models: [{ id: 'gpt-fast' }, { id: 'gpt-other' }, { id: 'gpt-think' }] })
  assert.equal(llm.modelListRequests[0]!.headers.authorization, 'Bearer sk-e2e-switch-key-0003')
  // When the API doesn't have this feature: it explains why instead of answering 500
  llm.modelList = { status: 404, message: 'no such route' }
  const none = await call('POST', '/providers/remote-models', { id: 'mock' })
  assert.deepEqual([none.status, none.json.ok, none.json.error.status], [200, false, 404])

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：主人让它看看周围 → 它要一张简图 → 能看图的模型真的收到这张图（下一轮不再重发）；换成看不了图的模型，工具清单里就没有看图的工具了，它照旧直接调也只给文字；面板上看得到它看的图', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(
    path.join(tmp.dir, 'config.json'),
    JSON.stringify({
      version: 2,
      panel: { password: 'preset-password-for-e2e' },
      providers: [
        { id: 'ant', label: '能看图的', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'sk-e2e-vision-key-0004', models: [{ id: 'eyes', name: 'claude-eyes', vision: true }] },
        { id: 'oa', label: '只认字的', kind: 'openai-chat', baseUrl: llm.openaiBaseUrl, apiKey: 'sk-e2e-vision-key-0005', models: [{ id: 'text', name: 'gpt-text' }, { id: 'eyes', name: 'gpt-eyes', vision: true }] },
      ],
      activeProviderId: 'ant',
      activeModelId: 'eyes',
    }),
    { mode: 0o600 },
  )
  const brain = startBrain(tmp.dir, bridge, { talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}\n--- rejected by the mock llm ---\n${JSON.stringify(llm.rejected)}`
  const origin = await waitFor('panel address', () => /panel address: (http:\/\/127\.0\.0\.1:\d+)\//.exec(brain.output())?.[1], 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  let cookie = ''
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${origin}/api${route}`, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, json: (await res.json().catch(() => undefined)) as any, headers: res.headers }
  }
  cookie = (await call('POST', '/login', { password: 'preset-password-for-e2e' })).headers.getSetCookie()[0]!.split(';')[0]!
  const isPng = (bytes: Buffer) => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  /** Has it look around and waits for the turn to finish; returns the requests this turn sent to the model. */
  const look = async (words: string, input: Record<string, unknown>) => {
    const before = llm.requests.length
    llm.enqueue({ toolCalls: [{ name: 'view_area', input }] }, { text: '看到了' })
    bridge.whisper('Alu', 'Steve', words)
    await waitFor(`turn "${words}" finished`, () => llm.requests.length === before + 2, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
    return llm.requests.slice(before)
  }

  // 1. Anthropic-compatible, able to see images: the body was asked for that box, and the picture was sent to the
  //    model inside tool_result (the mock service checked the image as the real API does)
  const first = await look('看看你周围', { radius: 6 })
  assert.deepEqual(llm.rejected, [], diag())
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
  const second = await look('再从上面看看', { radius: 6, view: 'top' })
  assert.deepEqual(llm.rejected, [], diag())
  assert.deepEqual(second.map((r) => imagesInRequest(r).length), [0, 1])
  assert.equal(JSON.stringify(second[0]!.body).includes(sent.bytes.toString('base64').slice(0, 300)), false)
  assert.match(JSON.stringify(second[0]!.body), /\[picture seen earlier, no longer attached: iso view from the southeast corner of the world at x 4\.\.16, y 61\.\.72, z -10\.\.2\./)

  // 3. On the panel: these two results in the conversation log each have a picture, which can be fetched by its id
  //    and is the one sent to the model
  const entries = ((await call('GET', '/log')).json.entries as { kind: string; who?: string; pictures?: string[] }[]).filter((e) => e.kind === 'tool_result' && e.who === 'view_area')
  assert.deepEqual(entries.map((e) => e.pictures?.length), [1, 1])
  const shown = await fetch(`${origin}/api/pictures/file?id=${entries[0]!.pictures![0]}`, { headers: { cookie } })
  assert.equal(shown.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await shown.arrayBuffer()), sent.bytes)

  // For a model that can see images the tool list has all three picture tools
  const namesIn = (request: (typeof first)[number]): string[] => (request.body.tools as { name?: string; function?: { name: string } }[]).map((tool) => tool.name ?? tool.function!.name)
  assert.deepEqual(['view_area', 'view_image', 'view_draft'].map((name) => namesIn(first[0]!).includes(name)), [true, true, true])

  // 4. Switched to a model that can't see images (OpenAI-compatible): view_area and view_image aren't in the tool
  //    list any more (view_draft stays, text only);
  //    calling view_area directly out of old habit still runs, gives only text, and there is no image in the request
  assert.equal((await call('POST', '/models/use', { providerId: 'oa', modelId: 'text' })).status, 200)
  const blind = await look('现在呢', { radius: 6 })
  assert.deepEqual(['view_area', 'view_image', 'view_draft'].map((name) => namesIn(blind[0]!).includes(name)), [false, false, true])
  assert.deepEqual(llm.rejected, [], diag())
  assert.deepEqual(blind.map((r) => [r.api, imagesInRequest(r).length]), [['openai', 0], ['openai', 0]])
  const words = blind[1]!.body.messages.at(-1)
  assert.equal(words.role, 'tool')
  assert.match(words.content, /^No picture is attached: the model you are running on cannot see pictures/)
  assert.match(words.content, /\nLayer by layer, from the bottom up:\ny=61\.\.63: 169 of 169 cells filled: 169 stone\n/)

  // 5. Switched to the model of the same provider that can see images: in OpenAI's format the image is in a user
  //    message right after the tool result
  assert.equal((await call('POST', '/models/use', { providerId: 'oa', modelId: 'eyes' })).status, 200)
  const again = await look('再看一眼', { radius: 6, view: 'side', from: 'south' })
  assert.deepEqual(llm.rejected, [], diag())
  assert.deepEqual(again.map((r) => imagesInRequest(r).length), [0, 1])
  const tail = again[1]!.body.messages.slice(-2)
  assert.deepEqual([tail[0].role, tail[1].role, tail[1].content.map((part: { type: string }) => part.type)], ['tool', 'user', ['text', 'image_url']])
  assert.match(tail[0].content, /\[The picture is in the next message\.\]$/)

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
  // The history on disk has no image content at all
  const history = fs.readFileSync(path.join(tmp.dir, 'history.json'), 'utf8')
  assert.equal(history.includes('iVBORw0KGgo'), false)
  assert.ok(history.includes('picture seen earlier, no longer attached'))
})

it('端到端：只有机器配方的东西（钢杆）→ 它查配方、找机器、取料、用车床加工 → 取回产物后告诉主人；没电的机器开不了工', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(
    path.join(tmp.dir, 'config.json'),
    JSON.stringify({
      providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }],
      activeProviderId: 'mock',
    }),
    { mode: 0o600 },
  )
  const brain = startBrain(tmp.dir, bridge, { talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const seen = (n: number) => JSON.stringify(llm.requests[n]!.body.messages.at(-1))
  const GT = 'gregtech:gt.metaitem.01'
  const chest = bridge.containers[0]!
  const lathe = bridge.machines.find((m) => m.recipes === 'Lathe')!
  const assembler = bridge.machines.find((m) => m.recipes === 'Assembler')!

  // 1. Look up the recipe → find the lathe → fetch two steel ingots and queue the processing
  llm.enqueue(
    { toolCalls: [{ name: 'find_recipes', input: { id: GT, meta: 23305 } }] },
    { toolCalls: [{ name: 'find_machines', input: {} }] },
    {
      toolCalls: [
        { name: 'withdraw_items', input: { container: { x: chest.x, y: chest.y, z: chest.z }, items: [{ id: GT, meta: 11305, count: 2 }] } },
        { name: 'process_items', input: { machine: { x: lathe.x, y: lathe.y, z: lathe.z }, inputs: [{ id: GT, meta: 11305, count: 2 }], queue: true } },
      ],
    },
    { text: '' },
  )
  bridge.whisper('Alu', 'Steve', '车两根钢杆')
  await waitFor('first turn finished', () => llm.requests.length === 4, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.match(seen(1), /Lathe, LV \(16 EU\/t\), 8 s: 1× gregtech:gt\.metaitem\.01\/11305 \\"Steel Ingot\\" -> 1× gregtech:gt\.metaitem\.01\/23305 \\"Steel Rod\\" \+ 2× gregtech:gt\.metaitem\.01\/1305 \\"Small Pile of Steel Dust\\"/)
  assert.match(seen(2), /- \(16,64,-4\) \\"Advanced Lathe\\": runs Lathe recipes, tier MV, 1 input slot\(s\), has power \(51200 EU stored\), idle, 6 blocks away/)
  assert.match(seen(2), /- \(18,64,-4\) \\"Basic Assembling Machine\\": runs Assembler recipes, tier LV, 6 input slot\(s\), NO POWER \(0 EU stored\), idle/)
  assert.deepEqual(
    bridge.requestsOf('task.start').map((p) => p.task),
    [
      { type: 'withdraw', container: { x: chest.x, y: chest.y, z: chest.z }, items: [{ id: GT, meta: 11305, count: 2 }] },
      { type: 'process', machine: { x: lathe.x, y: lathe.y, z: lathe.z }, inputs: [{ id: GT, meta: 11305, count: 2 }] },
    ],
  )

  // 2. Processing comes right after the fetch (it saw the message that the fetch ended within this turn); the lathe
  //    finishes, and it is woken and sees what was taken back
  await waitFor('the goal turn finished', () => llm.requests.length === 4, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.equal(bridge.bots.get('Alu')?.task?.type, 'process')
  llm.enqueue(
    // Then it tries the two steel rods in an assembler without power: that can't start. The task fails on the spot,
    // and it sees the message right after (in whichever step of this turn it arrives,
    // or by being woken once more if it comes too late), and tells the owner
    { toolCalls: [{ name: 'process_items', input: { machine: { x: assembler.x, y: assembler.y, z: assembler.z }, inputs: [{ id: GT, meta: 23305, count: 2 }] } }] },
  )
  // Seeing that the assembler's task failed, it stops and leaves a sentence (which wakes the talk line, and that
  // tells the owner); what it leaves while a task is still running is only background
  llm.fallback = (req) => (JSON.stringify(req.body.messages.at(-1)).includes('任务 t3（process）失败了') ? { text: '钢杆车好了两根；组装机没电，开不了。' } : { text: '' })
  bridge.completeTask('Alu')
  await waitFor('second process task ended', () => bridge.bots.get('Alu')?.recent.some((x) => x.id === 't3'), 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.match(seen(4), /任务 t2（process）完成了。 结果：put 2 item\(s\) into the machine; it finished 2 round\(s\) of a recipe, making 2× gregtech:gt\.metaitem\.01\/23305 \\"Steel Rod\\", 4× gregtech:gt\.metaitem\.01\/1305 \\"Small Pile of Steel Dust\\" in all; net inventory gain: 2× gregtech:gt\.metaitem\.01\/23305 \\"Steel Rod\\", 4× gregtech:gt\.metaitem\.01\/1305 \\"Small Pile of Steel Dust\\"; freeSlots \d+/)

  // 3. The machine without power: the task fails with invalid, it sees the machine's state and tells the owner
  await waitFor('brain told Steve', () => bridge.commandLog.length === 1, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await waitFor('the turn finished', () => llm.requests.length >= 6, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  // The failure message reaches only the work line, and only once: after the tool results of one of its steps, or by
  // waking it once more when the turn had already ended
  const newest = (): string[] => llm.requests.map((_, n) => seen(n)).filter((text) => /任务 t3（process）失败了/.test(text))
  await waitFor('the failure reached the worker', () => newest().length > 0, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const failed = newest()[0]!
  assert.equal(llm.requests.filter((_, n) => seen(n).includes('任务 t3（process）失败了') && seen(n).includes('需要你处理的事')).length, 1)
  assert.equal(talk.requests.some((r) => JSON.stringify(r.body.messages).includes('任务 t3')), false)
  assert.match(failed, /需要你处理的事/)
  assert.match(failed, /任务 t3（process）失败了：invalid — the machine did not start/)
  assert.match(failed, /machine \\"Basic Assembling Machine\\" at \(18,64,-4\): runs Assembler recipes, tier LV, 6 input slot\(s\), NO POWER \(0 EU stored\), idle/)
  // The ingredients were taken back: the two steel rods are still carried, and the steel ingots are used up
  const carried = (meta: number) => bridge.bots.get('Alu')!.inventory.filter((i) => i.id === GT && i.meta === meta).reduce((n, i) => n + i.count, 0)
  assert.deepEqual([carried(23305), carried(1305), carried(11305)], [2, 4, 0])

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：主人指着一个箱子说“把抽屉管理器管着的、不到 128 个的东西都搬到这个箱子里” → 它看清哪个箱子没接管道、写一行程序调库函数列出不到 128 的格子、写一个例程一样样搬 → 例程在后台跑完才把它叫醒 → 东西真的搬过去了', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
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
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(path.join(tmp.dir, 'config.json'), JSON.stringify({ providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }], activeProviderId: 'mock' }), { mode: 0o600 })
  const brain = startBrain(tmp.dir, bridge, { talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const seen = (n: number): string => {
    const last = llm.requests[n]!.body.messages.at(-1)
    return (last.content as { type: string; text?: string; content?: unknown }[]).map((b) => (typeof b.text === 'string' ? b.text : typeof b.content === 'string' ? b.content : JSON.stringify(b.content))).join('\n')
  }

  // The routine's program is the very example in the routines manual, with just the two coordinates replaced by those
  // here
  const manual = fs.readFileSync(path.join(BRAIN_ROOT, 'manuals', 'routines.md'), 'utf8')
  const example = /# 例子：把抽屉里不到 128 个的东西都搬到一个箱子里\n```js\n([\s\S]*?)```/.exec(manual)?.[1]
  assert.ok(example, 'the routines manual has the example')
  const code = example.replace(/const controller = \{[^}]*\}/, `const controller = ${JSON.stringify(CONTROLLER)}`).replace(/const chest = \{[^}]*\}/, `const chest = ${JSON.stringify(CHEST)}`)
  assert.notEqual(code, example)

  // 1. In one turn: look at nearby containers → look at the compartments of the drawer controller with fewer than 128
  //    → start the routine → end the turn.
  //    list_drawers is a library function and not in its tool list: following the index after run_program's
  //    description, it calls it with a one-line program
  llm.enqueue(
    { toolCalls: [{ name: 'list_containers', input: {} }] },
    { toolCalls: [{ name: 'run_program', input: { code: `return (await tool("list_drawers", ${JSON.stringify({ ...CONTROLLER, below: 128 })})).text` } }] },
    { toolCalls: [{ name: 'start_routine', input: { code, name: '整理抽屉' } }] },
    { text: '' },
  )
  // 2. The routine finishes and wakes it: it tells the owner
  llm.enqueue({ text: '搬完了，两样。' })
  bridge.whisper('Alu', 'Steve', '把抽屉管理器管着的、不到 128 个的东西都搬到这个箱子里')
  await waitFor('told the owner', () => bridge.commandLog.some((c) => c.command.includes('搬完了，两样。')), 20_000).catch((e) => assert.fail(`${e.message}\n${llm.requests.map((_, n) => seen(n)).join('\n---\n')}${diag()}`))

  // The owner pointed at the near chest without a pipe; the other one has a pipe attached, which the message states
  assert.match(seen(0), /Steve 站在 \(12,64,3\) 面朝北，指着 Compressed Chest \(12,64,-4\)［容器］；面前还有：/)
  assert.match(seen(0), /Compressed Chest \(6,66,-6\)［容器］（接着Brass Item Pipe）/)
  assert.match(seen(1), /\n- \(6,66,-6\) Compressed Chest \[IronChest:BlockIronChest\] 0\/243 slots used \(AUTOMATED: Brass Item Pipe at \(6,66,-7\) feeds or drains it\): empty/)
  // list_drawers isn't in the tool list it gets; it knows about the function from the library index after
  // run_program's description and from list_containers's result
  const offered = llm.requests[0]!.body.tools as { name: string; description: string }[]
  assert.equal(offered.some((tool) => tool.name === 'list_drawers'), false)
  assert.match(offered.find((tool) => tool.name === 'run_program')!.description, /\n- list_drawers \{x, y, z, below\?, page\?\}: /)
  assert.match(seen(1), /\n- \(14,66,-6\) Drawer Controller \[StorageDrawers:controller\] \[drawer controller\] 4\/4 drawer slots used \(manages 2 drawer block\(s\); the library function list_drawers lists what they hold, given this position\)/)
  assert.deepEqual(seen(2).split('\n').slice(1), [
    'Returned: The drawer controller at (14,66,-6) manages 2 drawer block(s): 4 of 4 slots hold something. 2 slots holding fewer than 128:',
    '- (15,64,-6) slot 0: 40× Coal [minecraft:coal], room for 2008 more',
    '- (16,64,-6) slot 0: 7× Steel Ingot [gregtech:gt.metaitem.01/11305], room for 2041 more',
  ])
  assert.match(seen(3), /^Routine r1 \("整理抽屉"\) started in the background\. It may run for up to 120 minutes\. It runs on its own: when it finishes, fails or is stopped, its outcome and log come to you by themselves/)

  // The routine did it step by step by itself, one fetched and one stored at a time. None of the four tasks woke the
  // model separately, and the model was only called for two turns in all
  assert.deepEqual(
    bridge.requestsOf('task.start').map((p) => p.task),
    [
      { type: 'withdraw', container: { x: 15, y: 64, z: -6 }, items: [{ id: 'minecraft:coal', meta: 0, count: 40 }] },
      { type: 'deposit', container: CHEST, items: [{ id: 'minecraft:coal', meta: 0 }] },
      { type: 'withdraw', container: { x: 16, y: 64, z: -6 }, items: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, count: 7 }] },
      { type: 'deposit', container: CHEST, items: [{ id: 'gregtech:gt.metaitem.01', meta: 11305 }] },
    ],
  )
  await waitFor('second turn finished', () => llm.requests.length === 5, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const woken = seen(4)
  assert.match(woken, /你启动的例程有结果了/)
  assert.match(woken, /Routine r1 \("整理抽屉"\) finished: the program finished\. 5 tool call\(s\), 4 task\(s\), \d+ s in all\.\nIt returned: 搬完 2 格\n/)
  assert.match(woken, /Its log \(last 1 line\(s\)\):\n {2}要搬 2 格/)
  assert.equal(llm.requests.some((_, n) => /任务 t\d+（(withdraw|deposit)）/.test(seen(n))), false, 'no task of the routine woke the model by itself')

  // In the game: the two kinds with fewer than 128 are in the chest the owner pointed at, the two with enough are
  // still in the drawers, and nothing is left on it
  const chest = bridge.containers[0]!
  assert.deepEqual(chest.items.map((i) => [i.id, i.meta, i.count]), [['minecraft:coal', 0, 40], ['gregtech:gt.metaitem.01', 11305, 7]])
  assert.deepEqual(bridge.containers.filter((c) => c.kind === 'drawers').map((c) => c.items.map((i) => [i.id, i.count])), [[['minecraft:cobblestone', 12800]], [['minecraft:redstone', 128]]])
  assert.equal(bridge.bots.get('Alu')!.inventory.some((i) => i.id === 'minecraft:coal' || i.meta === 11305), false)
  assert.deepEqual(bridge.containers[1]!.items, [], 'the chest with a pipe attached was left alone')

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：主人指着一个装了 102 种东西的压缩箱问“里面都有什么” → 它看附近的容器，那一行只列了前 30 种并写明怎么看全 → 它以那个箱子为中心、radius 0 再看一次，102 种一样不少', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
  // By default the body lists only 60 kinds per container; everything takes kinds (an optional parameter of
  // world.containers in the protocol)
  const BIG = { x: 14, y: 64, z: -6 }
  const things = Array.from({ length: 102 }, (_, n) => ({ id: 'demo:thing', meta: n, count: 200 - n, name: `Thing ${n}` }))
  bridge.containers = [
    { x: 12, y: 64, z: -4, id: 'minecraft:chest', name: 'Chest', slots: 27, items: [{ id: 'minecraft:coal', meta: 0, count: 5, name: 'Coal' }] },
    { ...BIG, id: 'IronChest:BlockIronChest', name: 'Compressed Chest', slots: 243, items: things },
  ]
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(path.join(tmp.dir, 'config.json'), JSON.stringify({ providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }], activeProviderId: 'mock' }), { mode: 0o600 })
  const brain = startBrain(tmp.dir, bridge, { talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const seen = (n: number): string => {
    const last = llm.requests[n]!.body.messages.at(-1)
    return (last.content as { type: string; text?: string; content?: unknown }[]).map((b) => (typeof b.text === 'string' ? b.text : typeof b.content === 'string' ? b.content : JSON.stringify(b.content))).join('\n')
  }

  llm.enqueue(
    { toolCalls: [{ name: 'list_containers', input: {} }] },
    { toolCalls: [{ name: 'list_containers', input: { at: BIG, radius: 0 } }] },
    { text: '一共 102 种，最多的是 Thing 0（200 个）。' },
  )
  bridge.whisper('Alu', 'Steve', '那个压缩箱里都有什么')
  await waitFor('told the owner', () => bridge.commandLog.some((c) => c.command.includes('一共 102 种')), 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))

  // The first look around: the large chest's line stops at the 30th kind and states that there are 72 more, and the
  // end of the result says how to see everything
  const around = seen(1).split('\n')
  assert.match(around.find((line) => line.includes('Compressed Chest'))!, /102\/243 slots used: 200× demo:thing "Thing 0", .*, 171× demo:thing\/29 "Thing 29", … and 72 more kinds$/)
  assert.equal(around.at(-1), 'Where a line ends in "… more kinds", the rest is not shown here: list_containers with "at" that container and radius 0 lists everything in it (in a program, r.data.containers has every kind).')
  // The second time only this one: all 102 kinds are there, without "more not listed"
  const whole = seen(2).split('\n')
  assert.deepEqual([whole.length, whole[0]], [2, 'Within 0 blocks of (14,64,-6): 1 container(s).'])
  assert.equal(whole[1]!.split(': ')[1]!.split(', ').length, 102)
  assert.match(whole[1]!, /, 99× demo:thing\/101 "Thing 101"$/)
  assert.doesNotMatch(seen(2), /more kinds/)
  // What the body was asked: both times for everything in each container (kinds), the second time around that chest
  // with radius 0
  assert.deepEqual(bridge.requestsOf('world.containers').map((p) => [p.radius, p.kinds, p.x ?? p.bot]), [[16, 2000, 'Alu'], [0, 2000, 14]])

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：主人说“做一个小背包，做好后把圆石放进去” → 它照本地配方册手工合成 → 右键试了一下新做的包 → 把圆石放进身上的包里（不用走到哪个箱子）→ 告诉主人', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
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
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(path.join(tmp.dir, 'config.json'), JSON.stringify({ providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }], activeProviderId: 'mock' }), { mode: 0o600 })
  // A small local recipe book: only this one
  const packdata = path.join(tmp.dir, 'packdata')
  fs.mkdirSync(packdata)
  fs.writeFileSync(
    path.join(packdata, 'items.jsonl'),
    [
      { id: 'Backpack:backpack', meta: 0, name: '小背包', en: 'Backpack' },
      { id: 'Backpack:tannedLeather', meta: 0, name: '鞣制皮革', en: 'Tanned Leather' },
      { id: 'harvestcraft:wovencottonItem', meta: 0, name: '织棉', en: 'Woven Cotton' },
      { ...RING, name: '钢环', en: 'Steel Ring', ores: ['ringSteel'] },
      { id: 'minecraft:cobblestone', meta: 0, name: '圆石', en: 'Cobblestone' },
    ]
      .map((i) => JSON.stringify(i))
      .join('\n'),
  )
  fs.writeFileSync(path.join(packdata, 'handlers.json'), JSON.stringify([{ key: 'codechicken.nei.recipe.ShapedRecipeHandler', name: '有序合成', grid: true, machines: [], recipes: 1, read: 'all' }]))
  const leather = (g: number) => ({ id: 'Backpack:tannedLeather', meta: 0, n: 1, g })
  const cotton = (g: number) => ({ id: 'harvestcraft:wovencottonItem', meta: 0, n: 1, g })
  fs.writeFileSync(
    path.join(packdata, 'recipes.jsonl'),
    `${JSON.stringify({ h: 'codechicken.nei.recipe.ShapedRecipeHandler', in: [leather(0), cotton(1), leather(2), leather(3), { ...RING, n: 1, g: 4 }, leather(5), leather(6), cotton(7), cotton(8)], out: [{ id: 'Backpack:backpack', meta: 0, n: 1 }] })}\n`,
  )
  const brain = startBrain(tmp.dir, bridge, { packdata, talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const seen = (n: number): string => {
    const last = llm.requests[n]!.body.messages.at(-1)
    return (last.content as { type: string; text?: string; content?: unknown }[]).map((b) => (typeof b.text === 'string' ? b.text : typeof b.content === 'string' ? b.content : JSON.stringify(b.content))).join('\n')
  }
  const all = () => llm.requests.map((_, n) => seen(n)).join('\n---\n')
  const chest = bridge.containers[0]!
  const at = { x: chest.x, y: chest.y, z: chest.z }
  const BAG = { id: 'Backpack:backpack' }

  // 1. Look up how it is made, fetch, craft (the last one queued)
  llm.enqueue(
    { toolCalls: [{ name: 'find_recipes', input: { id: 'Backpack:backpack' } }] },
    {
      toolCalls: [
        { name: 'withdraw_items', input: { container: at, items: [{ id: 'Backpack:tannedLeather', count: 5 }, { id: 'harvestcraft:wovencottonItem', count: 3 }, { ...RING, count: 1 }] } },
        { name: 'craft_item', input: { recipe: 0, queue: true } },
      ],
    },
    { text: '' },
  )
  bridge.whisper('Alu', 'Steve', '做一个小背包，做好后把圆石放进去')
  await waitFor('the goal turn finished', () => llm.requests.length === 3, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.match(seen(1), /\n {3}#0: 5× 鞣制皮革 \[Backpack:tannedLeather\] \+ 3× 织棉 \[harvestcraft:wovencottonItem\] \+ 1× 钢环 \[gregtech:gt\.metaitem\.01\/28305\] → 1× 小背包 — needs a crafting table \(3x3\)/)
  assert.equal(bridge.bots.get('Alu')?.task?.type, 'craft', `the craft task is running${diag()}`)

  // 2. The crafting is done → right-click with the bag once (to see what it is) → learn that it can be opened → put
  //    the cobblestone into the bag → tell the owner.
  //    The mock body does both tasks at once: the results follow that step's tool results, and it goes on within one
  //    turn
  llm.enqueue(
    { toolCalls: [{ name: 'use_item', input: BAG }] },
    { toolCalls: [{ name: 'deposit_items', input: { bag: BAG, items: [{ id: 'minecraft:cobblestone', count: 64 }] } }] },
    { text: '小背包做好了，圆石放进去了。' },
  )
  bridge.completeTask('Alu')
  await waitFor('told the owner', () => bridge.commandLog.some((c) => c.command.includes('小背包做好了')), 15_000).catch((e) => assert.fail(`${e.message}\n${all()}${diag()}`))
  assert.match(all(), /任务 t2（craft）完成了。 结果：crafted 1× Backpack:backpack "小背包", freeSlots \d+/)
  // The visible changes after right-clicking: nothing gained or lost, and a GUI was opened
  assert.match(all(), /任务 t3（use）完成了。 结果：used "小背包"; gained: nothing; lost: nothing; it opened a screen, which was closed again: open_screen with the same item,.*bag opens an item by using it in air only; health 20; food 20; freeSlots \d+/)
  assert.match(all(), /任务 t4（deposit）完成了。 结果：\{"moved":64,"freeSlots":\d+\}/)
  // The task given to the body: the bag is "the GUI that opens when right-clicking with this carried item" and not a
  // position
  assert.deepEqual(
    bridge.requestsOf('task.start').slice(2).map((p) => p.task),
    [
      { type: 'use', item: BAG },
      { type: 'deposit', container: { item: BAG }, items: [{ id: 'minecraft:cobblestone', count: 64 }] },
    ],
  )
  // In the game: the bag is carried, the 64 cobblestone are in the bag, and none are carried loose any more
  const inventory = bridge.bots.get('Alu')!.inventory
  assert.equal(inventory.filter((i) => i.id === 'Backpack:backpack').reduce((n, i) => n + i.count, 0), 1)
  assert.equal(inventory.some((i) => i.id === 'minecraft:cobblestone'), false)
  assert.deepEqual(bridge.bags.get('Backpack:backpack'), [{ id: 'minecraft:cobblestone', meta: 0, name: 'Cobblestone', count: 64 }])

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：例程在后台跑的时候，主人在面板概览页看得到它做到哪一步，点“停止例程” → 例程停下、它正在做的任务被取消、它被叫醒时知道是主人停的', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(
    path.join(tmp.dir, 'config.json'),
    JSON.stringify({ panel: { password: 'preset-password-for-e2e' }, providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }], activeProviderId: 'mock' }),
    { mode: 0o600 },
  )
  const brain = startBrain(tmp.dir, bridge, { talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  const origin = await waitFor('panel address', () => /panel address: (http:\/\/127\.0\.0\.1:\d+)\//.exec(brain.output())?.[1], 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  let cookie = ''
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${origin}/api${route}`, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, json: (await res.json().catch(() => undefined)) as any, headers: res.headers }
  }
  cookie = (await call('POST', '/login', { password: 'preset-password-for-e2e' })).headers.getSetCookie()[0]!.split(';')[0]!
  const seen = (n: number): string => {
    const last = llm.requests[n]!.body.messages.at(-1)
    return (last.content as { type: string; text?: string; content?: unknown }[]).map((b) => (typeof b.text === 'string' ? b.text : typeof b.content === 'string' ? b.content : JSON.stringify(b.content))).join('\n')
  }

  // 1. It starts a routine that walks somewhere (with the mock body a walking task ends only when someone says it is
  //    done, so the routine keeps waiting in this step)
  llm.enqueue({ toolCalls: [{ name: 'start_routine', input: { code: `log('出发'); await tool('go_to', { x: 40, z: 40 }); return '到了'`, name: '走一趟' } }] }, { text: '' })
  bridge.whisper('Alu', 'Steve', '去那边转一圈')
  await waitFor('the routine started walking', () => bridge.bots.get('Alu')?.task?.type === 'goto', 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))

  // 2. The panel's overview: the routine is running, which step and which task it is waiting for, and the program's
  //    log
  let shown: any
  // The overview is cached briefly, and the routine takes a moment to record the task number: wait until the panel
  // shows the task it is waiting for
  for (let n = 0; n < 50 && shown?.current?.taskId !== 't1'; n++) {
    if (n > 0) await new Promise((r) => setTimeout(r, 100))
    shown = (await call('GET', '/overview')).json.agent.routine
  }
  assert.ok(shown?.current, `the panel shows the routine and the step it waits for: ${JSON.stringify(shown)}${diag()}`)
  assert.deepEqual(
    { id: shown.id, name: shown.name, status: shown.status, calls: shown.calls, actions: shown.actions, tool: shown.current.tool, task: shown.current.taskId, logs: shown.logs },
    { id: 'r1', name: '走一趟', status: 'running', calls: 1, actions: 1, tool: 'go_to', task: 't1', logs: ['出发'] },
  )

  // 3. The owner clicks "Stop routine": the routine stops and the task it was doing is cancelled; it is woken and
  //    knows that the owner stopped it
  llm.enqueue({ text: '好，不走了。' })
  assert.deepEqual((await call('POST', '/routine/stop', {})).json, { stopped: true })
  await waitFor('told the owner', () => bridge.commandLog.some((c) => c.command.includes('好，不走了。')), 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.deepEqual(bridge.requestsOf('task.cancel'), [{ bot: 'Alu', id: 't1' }])
  assert.equal(bridge.bots.get('Alu')?.task, null)
  await waitFor('wake turn finished', () => llm.requests.length === 3, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.match(seen(2), /你启动的例程有结果了/)
  assert.match(seen(2), /Routine r1 \("走一趟"\) was STOPPED: your owner stopped it on the control panel\. 1 tool call\(s\), 1 task\(s\)/)
  // The cancelled task is only background and didn't wake it for another turn (three model calls in all is what was
  // waited for above)
  assert.match(seen(2), /\[最近发生的事（只是背景，不需要回应）\]\n\[[\d:]+\] 任务 t1（goto）被取消了。/)
  const after = (await call('GET', '/overview')).json.agent.routine
  assert.deepEqual([after.status, after.ending], ['stopped', 'your owner stopped it on the control panel'])
  // None is running any more
  assert.deepEqual((await call('POST', '/routine/stop', {})).json, { stopped: false })

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：主人说“做一个直升机桨叶” → 它自己一层层查做法、查库存，自己挑 → 查到模头（杆）没有库存也没有配方，卡住了：把查到的链作为提问交给对话线，由它问主人 → 主人说压模机里有一个，这句话原样带回给它 → 它把这条做法写成自己的手册，从压模机原料格里取出来，接着做完', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'], autoFinishMs: 30 })
  const llm = new MockLlm()
  const talk = relayTalk()
  // The base: the storage has steel ingots, dark steel plates, screws, gears, a screwdriver and a hammer, just no die
  // (rod); an extruder's input slot has one of the owner's
  installMockBase(bridge, [stack(P.steelIngot, 40), stack(P.steelScrew, 3), stack(P.steelGear, 1), stack(P.darkPlate, 4), stack(P.screwdriver, 1), stack(P.hammer, 1)], {}, [stack(P.rodShape, 1)])
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(path.join(tmp.dir, 'config.json'), JSON.stringify({ providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }], activeProviderId: 'mock' }), { mode: 0o600 })
  const packdata = path.join(tmp.dir, 'packdata')
  writePlanFixture(packdata)
  const brain = startBrain(tmp.dir, bridge, { packdata, talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const at = (m: { x: number; y: number; z: number }) => ({ x: m.x, y: m.y, z: m.z })
  const EXTRUDER_AT = at(bridge.machines.find((m) => m.name === 'Advanced Extruder')!)
  const CHEST_AT = at(bridge.containers[0]!)

  // The model: nobody laid out the route for it. It looks things up layer by layer (how it is made → stock → how to
  // make what is missing) and decides the next step after seeing each result.
  // The script lists "what it sees → what it does" in order; when what it sees isn't the next one expected, it does
  // nothing.
  type Step = { toolCalls?: { name: string; input: unknown }[]; text?: string }
  const call = (name: string, input: unknown): Step => ({ toolCalls: [{ name, input }] })
  // Telling the owner: stop and leave a sentence (which wakes the talk line; an ordinary report doesn't); what needs
  // an answer is sent as a question
  const say = (message: string): Step => ({ text: message })
  const ask = (message: string) => call('report', { text: message, question: true })
  const done = /任务 \w+（\w+）完成了/
  const script: [RegExp, Step][] = [
    [/Steve 私聊你：做一个直升机桨叶/, call('find_recipes', P.blades)],
    // The blade: 4 wrought iron shafts + 3 steel screws + a steel gear, with a screwdriver → is there stock of these
    [/^直升机桨叶 \[/, call('find_in_storage', { items: [P.shaft, P.steelScrew, P.steelGear, { ore: 'craftingToolScrewdriver' }] })],
    // No shafts → look up how shafts are made
    [/IC2:itemRecipePart\/12[^\n]*: none in storage here/, call('find_recipes', P.shaft)],
    // Extruder, 9 steel ingots each, needs a die (shaft) → check steel ingots and the die (shaft)
    [/^精炼铁柄 \[/, call('find_in_storage', { items: [P.steelIngot, P.shaftShape] })],
    [/miscutils:MU-metaitem\.01\/32040[^\n]*: none in storage here/, call('find_recipes', P.shaftShape)],
    // Die (shaft): by hand, 4 dark steel plates + die (rod), needs a hammer → check these three
    [/^模头（转轴） \[/, call('find_in_storage', { items: [P.darkPlate, P.rodShape, { ore: 'craftingToolHardHammer' }] })],
    // No die (rod) in stock → look up how it is made
    [/gregtech:gt\.metaitem\.01\/32351[^\n]*: none in storage here/, call('find_recipes', P.rodShape)],
    // No recipe. Stuck: it sends the chain it found and where it is stuck to the talk line as a question (and waits
    // for the answer), and the talk line asks the owner
    [/模头（杆） \[gregtech:gt\.metaitem\.01\/32351\]/, ask('查到这了：桨叶要 4 根精炼铁柄，柄用压模机做、要模头（转轴），模头（转轴）要 4 玄钢板加 1 个模头（杆）。模头（杆）仓库里没有，配方册里也没有做法。卡在这，你那有现成的吗？')],
    // The owner taught it: it records that as a manual of its own and then fetches as he said
    [/Steve 私聊你：压模机里有一个/, call('write_manual', { name: '模具从哪来', when: '缺模具、模头的时候', text: '主人说：缺模头时先看压模机的原料格里有没有（withdraw_items 给压模机的坐标，带 fromInputs）。那是他留在机器里的，拿之前问他。' })],
    [/^Saved as your manual "模具从哪来"/, call('withdraw_items', { container: EXTRUDER_AT, items: [stack(P.rodShape, 1)], fromInputs: true })],
    [done, call('withdraw_items', { container: CHEST_AT, items: [stack(P.darkPlate, 4), stack(P.hammer, 1), stack(P.steelIngot, 36), stack(P.steelScrew, 3), stack(P.steelGear, 1), stack(P.screwdriver, 1)] })],
    [done, call('craft_item', { recipe: R.shaftShape })],
    [done, call('process_items', { machine: EXTRUDER_AT, recipe: R.shaft, rounds: 4, wait: 400 })],
    [done, call('craft_item', { recipe: R.blades })],
    [done, say('直升机桨叶做好了。')],
  ]
  const seen: string[] = []
  let next = 0
  llm.fallback = (req) => {
    const last = req.body.messages.at(-1)
    const text = (last.content as { type: string; text?: string; content?: unknown }[]).map((b) => (typeof b.text === 'string' ? b.text : typeof b.content === 'string' ? b.content : JSON.stringify(b.content))).join('\n')
    seen.push(text)
    if (next < script.length && script[next]![0].test(text)) return script[next++]![1]
    return { text: '' }
  }

  // 1. It looks things up to the end by itself, gets stuck at the die (rod) and asks the owner; not a single task was
  //    started before that
  bridge.whisper('Alu', 'Steve', '做一个直升机桨叶')
  await waitFor('it asked the owner', () => bridge.commandLog.some((c) => c.command.includes('卡在这')), 20_000).catch((e) => assert.fail(`${e.message}\n(script stopped at step ${next})\n${seen.at(-1)}${diag()}`))
  assert.equal(bridge.requestsOf('task.start').length, 0, 'nothing is started before the owner answers')
  // What it asks has the chain it found and the thing it is stuck at, by the display names the tools gave
  // A long question goes out as several messages: read them as one
  const asked = bridge.commandLog.map((c) => c.command.replace(/^tell Steve /, '')).join('')
  assert.match(asked, /精炼铁柄.*模头（转轴）.*模头（杆）仓库里没有，配方册里也没有做法/)
  // The work line sent this to the talk line as a question (it doesn't speak to players itself), and the talk line
  // said it to the owner for it
  assert.ok(talk.requests.some((r) => /干活线提问（它在等回答，用 tell_worker 带话给它）：查到这了/.test(JSON.stringify(r.body.messages.at(-1)))))
  assert.ok(seen.some((x) => x.startsWith('Sent to the talk line as a question.')))
  // The tools told it facts and chose nothing for it: at the shafts it says where the extruder is and what state it
  // is in
  assert.match(seen.find((x) => x.startsWith('精炼铁柄 ['))!, /\n1\. 压模机 — 1 recipe\(s\); CAN RUN NOW on 进阶压模机 at \(18,64,-8\) MV\n/)

  // 2. The owner taught it with one sentence: it records it as a manual of its own, fetches accordingly and then
  //    finishes the rest
  bridge.whisper('Alu', 'Steve', '压模机里有一个，拿出来用吧')
  await waitFor('it reported the blades done', () => bridge.commandLog.some((c) => c.command.includes('直升机桨叶做好了')), 30_000).catch((e) => assert.fail(`${e.message}\n(script stopped at step ${next})\n${seen.at(-1)}${diag()}`))
  // The owner's answer was brought back by the talk line with the original words attached; the work line's context
  // continues, and it goes on from where it was stuck
  assert.ok(seen.some((x) => /对话线交给你的（这一句是它写的）：压模机里有一个，拿出来用吧\n[^\n]*\n {4}\[[\d:]+\] Steve 私聊你：压模机里有一个，拿出来用吧/.test(x)), seen.join('\n---\n'))
  assert.deepEqual(bridge.requestsOf('task.start').map((p) => (p.task as { type: string }).type), ['withdraw', 'withdraw', 'craft', 'process', 'craft'])
  assert.deepEqual(bridge.requestsOf('task.start')[0]!.task, { type: 'withdraw', container: EXTRUDER_AT, items: [stack(P.rodShape, 1)], fromInputs: true })
  assert.deepEqual([...bridge.bots.get('Alu')!.recent].reverse().map((task) => task.state), ['done', 'done', 'done', 'done', 'done'])
  const inventory = bridge.bots.get('Alu')!.inventory
  const has = (p: { id: string; meta: number }) => inventory.filter((i) => i.id === p.id && i.meta === p.meta).reduce((n, i) => n + i.count, 0)
  assert.deepEqual([has(P.blades), has(P.shaftShape), has(P.rodShape), has(P.steelIngot)], [1, 1, 0, 0])
  // What the owner taught became a manual of its own: in the data directory, marked as written by it (the owner can
  // see, change and delete it on the panel)
  assert.match(fs.readFileSync(path.join(tmp.dir, 'manuals', '模具从哪来.md'), 'utf8'), /^缺模具、模头的时候\n\n主人说：缺模头时先看压模机的原料格里有没有/)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp.dir, 'manuals', '.self.json'), 'utf8')), ['模具从哪来'])

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：主人让它压 4 根精炼铁柄、别站在机器前干等 → process_items 带 leave：料放进去、压模机开工，任务就结束，它被告知一轮多久、四轮大概多久、产物和模头留在机器里 → 趁这会儿去卷板机压 2 块钢板（也是放下就走，电路设成 1 不恢复）→ 回头从两台机器里把产物取回来，模头带 fromInputs 取回', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'], autoFinishMs: 30 })
  const llm = new MockLlm()
  const talk = relayTalk()
  installMockBase(bridge, [stack(P.steelIngot, 40), stack(P.shaftShape, 1)])
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(path.join(tmp.dir, 'config.json'), JSON.stringify({ providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }], activeProviderId: 'mock' }), { mode: 0o600 })
  const packdata = path.join(tmp.dir, 'packdata')
  writePlanFixture(packdata)
  const brain = startBrain(tmp.dir, bridge, { packdata, talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const at = (m: { x: number; y: number; z: number }) => ({ x: m.x, y: m.y, z: m.z })
  const extruder = bridge.machines.find((m) => m.name === 'Advanced Extruder')!
  const bender = bridge.machines.find((m) => m.name === 'Basic Bending Machine')!
  const CHEST_AT = at(bridge.containers[0]!)

  type Step = { toolCalls?: { name: string; input: unknown }[]; text?: string }
  const call = (name: string, input: unknown): Step => ({ toolCalls: [{ name, input }] })
  const done = /任务 \w+（withdraw）完成了/
  const script: [RegExp, Step][] = [
    [/Steve 私聊你：压 4 根精炼铁柄/, call('withdraw_items', { container: CHEST_AT, items: [stack(P.steelIngot, 38), stack(P.shaftShape, 1)] })],
    [done, call('process_items', { machine: at(extruder), recipe: R.shaft, rounds: 4, leave: true })],
    // The extruder was left after loading: while it runs, press two steel plates at the bending machine
    [/任务 \w+（process）完成了。 结果：put 37 item/, call('process_items', { machine: at(bender), recipe: R.bendSteel, rounds: 2, leave: true })],
    [/任务 \w+（process）完成了。 结果：put 2 item/, call('withdraw_items', { container: at(bender), items: [stack(P.steelPlate, 2)] })],
    [done, call('withdraw_items', { container: at(extruder), items: [stack(P.shaft, 4)] })],
    [done, call('withdraw_items', { container: at(extruder), items: [stack(P.shaftShape, 1)], fromInputs: true })],
    [done, { text: '4 根柄和 2 块钢板都取回来了。' }],
  ]
  const seen: string[] = []
  let next = 0
  llm.fallback = (req) => {
    const last = req.body.messages.at(-1)
    const text = (last.content as { type: string; text?: string; content?: unknown }[]).map((b) => (typeof b.text === 'string' ? b.text : typeof b.content === 'string' ? b.content : JSON.stringify(b.content))).join('\n')
    seen.push(text)
    if (next < script.length && script[next]![0].test(text)) return script[next++]![1]
    return { text: '' }
  }

  bridge.whisper('Alu', 'Steve', '压 4 根精炼铁柄，别站在机器前干等')
  await waitFor('it reported everything fetched', () => bridge.commandLog.some((c) => c.command.includes('都取回来了')), 30_000).catch((e) => assert.fail(`${e.message}\n(script stopped at step ${next})\n${seen.at(-1)}${diag()}`))

  // What the body was given: leave, and how many rounds of which recipe this batch is (the body doesn't use it and
  // returns it as it is); this recipe needs no circuit, so the circuit is cleared to 0
  const started = bridge.requestsOf('task.start').map((p) => p.task as Record<string, unknown>)
  assert.deepEqual(started.map((task) => task.type), ['withdraw', 'process', 'process', 'withdraw', 'withdraw', 'withdraw'])
  assert.deepEqual(started[1], { type: 'process', machine: at(extruder), inputs: [stack(P.steelIngot, 36), { ...stack(P.shaftShape, 1), stays: true }], circuit: 0, expect: [stack(P.shaft, 4)], leave: true, recipe: { ref: R.shaft, rounds: 4, ticks: 1280 } })
  // A round on the extruder is 1280 ticks (64 seconds), and at the moment of leaving the first had run 1 second: 63
  // seconds left in this round, and 4×64−1 = 255 seconds for all four
  const left = seen.find((x) => /结果：put 37 item/.test(x))!
  assert.match(left, /put 37 item\(s\) into the machine; it started, and the task ended there without waiting for it\. On this machine a round takes 1 min 4 s; the one running has about 1 min 3 s left, all 4 rounds about 4 min 15 s from now\. Nothing reports when it finishes: find_machines or inspect_block shows whether it is still busy, and set_reminder wakes you after the minutes you give\./)
  // The circuit was cleared to 0 and was 0 before: nothing changed, so it isn't mentioned
  assert.doesNotMatch(left, /Programmed circuit/)
  assert.match(left, /withdraw_items with container \(18,64,-8\) takes the products \(a multiblock: from its output bus\), and with fromInputs: true what sits in its input slots; freeSlots \d+/)
  // The bending machine's circuit was set to 1 and not changed back
  assert.match(seen.find((x) => /结果：put 2 item/.test(x))!, /a round takes 2\.8 s; the one running has about 1\.8 s left, all 2 rounds about 4\.6 s from now\..*Programmed circuit: now 1, it was 0 \(none\); it stays 1 until someone sets it again/)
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
  const inventory = bridge.bots.get('Alu')!.inventory
  const has = (p: { id: string; meta: number }) => inventory.filter((i) => i.id === p.id && i.meta === p.meta).reduce((n, i) => n + i.count, 0)
  assert.deepEqual([has(P.shaft), has(P.shaftShape), has(P.steelPlate), has(P.steelIngot)], [4, 1, 2, 0])

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：自动上下线开着 → 服务器上没有真人、它也没事，过几秒自己下线（不算“被弄下线”）→ 主人在面板上发指令：它先上线，指令照常到对话线 → 办完又下线 → 大脑重启：它还是下线，不被叫出来 → 有真人进服：它上线 → 主人手动点下线后，再有人进服也不上来', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  bridge.players = []
  const llm = new MockLlm()
  llm.fallback = () => ({ text: '' })
  const talk = relayTalk()
  await bridge.start()
  await llm.start()
  await talk.start()
  // The owner wants it online; automatic login and logout is on, and with nobody there and nothing to do it goes
  // offline after 3 seconds (0.05 minutes)
  const password = 'e2e-panel-password'
  fs.writeFileSync(
    path.join(tmp.dir, 'config.json'),
    JSON.stringify({
      providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }],
      activeProviderId: 'mock',
      bot: { name: 'Alu', wantOnline: true, presence: { idleOffline: true, idleMinutes: 0.05 }, environment: { name: '测试服', rules: '材料随便用。' } },
      panel: { password },
    }),
    { mode: 0o600 },
  )
  let brain = startBrain(tmp.dir, bridge, { talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  const alu = () => bridge.bots.get('Alu')!
  const saved = () => JSON.parse(fs.readFileSync(path.join(tmp.dir, 'config.json'), 'utf8')).bot as { wantOnline: boolean; awayIdle: boolean }
  let origin = ''
  let cookie = ''
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${origin}/api${route}`, { method, headers: { ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
    const json: any = await res.json().catch(() => undefined)
    assert.equal(res.status, 200, `${method} ${route} → ${res.status} ${JSON.stringify(json)}${diag()}`)
    return { json, headers: res.headers }
  }
  const panelUp = () => waitFor('the panel address', () => /panel address: (http:\/\/127\.0\.0\.1:\d+)\//.exec(brain.output())?.[1], 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const logged = async (): Promise<string[]> => ((await call('GET', '/log')).json.entries as { text: string }[]).map((e) => e.text)
  /**
   * Until this entry appears in the activity log (the entries for going offline and online are written only after the
   * body agreed).
   */
  const untilLogged = async (text: string): Promise<string[]> => {
    for (let i = 0; i < 100; i++) {
      const all = await logged()
      if (all.includes(text)) return all
      await new Promise((r) => setTimeout(r, 50))
    }
    return assert.fail(`the brain never logged: ${text}\n${(await logged()).join('\n')}${diag()}`)
  }

  // 1. Connected to the game, it comes online as the owner wants; with nobody there and nothing to do it goes offline
  //    by itself after a few seconds
  origin = (await panelUp())!
  cookie = (await call('POST', '/login', { password })).headers.getSetCookie()[0]!.split(';')[0]!
  await waitFor('it came online', () => alu().online, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await waitFor('it went offline by itself', () => !alu().online, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const first = await untilLogged('Alu 自动下线了：服务器上没有真人，它手上也没有事，已经 0.05 分钟。有真人进服、主人在面板上发指令、或者它定的提醒到点，它会自己再上来。')
  // It went offline by itself: the owner's choice is still "online", and it wasn't taken for "taken offline by
  // someone"
  assert.deepEqual(saved(), { ...saved(), wantOnline: true, awayIdle: true })
  assert.equal(first.some((x) => x.includes('被弄下线了')), false)
  assert.equal((await call('GET', '/status')).json.agents[1].body.awayIdle, true)
  // On the panel the owner records an entry in the base methods (what a machine is for): it is the same list the bot
  // uses
  assert.equal((await call('PUT', '/methods', { machine: { x: 1, y: 64, z: 2 }, does: '专门做导线' })).json.entry.key, 'machine:1,64,2')

  // 2. The owner sends a command on the panel: it comes online first, and the command reaches the talk line as usual
  await call('POST', '/command', { text: '看一眼仓库还剩多少钢锭' })
  assert.equal(alu().online, true)
  await waitFor('the command reached the talk line', () => talk.requests.some((r) => JSON.stringify(r.body.messages).includes('看一眼仓库还剩多少钢锭')), 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await untilLogged('Alu 自动上线了：主人在面板上发了指令。')
  // "This server" from the settings is in the prompt of its turn
  assert.ok(talk.requests.some((r) => JSON.stringify(r.body).includes('主人叫它「测试服」') && JSON.stringify(r.body).includes('材料随便用。')))
  // The entry just recorded on the panel is there too: the prompt says that 1 machine has a recorded purpose
  assert.ok(talk.requests.some((r) => JSON.stringify(r.body).includes('# 基地的做法') && JSON.stringify(r.body).includes('另外记着 1 台机器各是干什么的')))
  // The job is done and still nobody is there: offline again
  await waitFor('it went offline again', () => !alu().online, 20_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.equal(saved().awayIdle, true)

  // 3. The brain restarts: it is offline automatically at the moment, and isn't called out after connecting to the
  //    game
  const spawns = bridge.requestsOf('bot.spawn').length
  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
  brain = startBrain(tmp.dir, bridge, { talk })
  origin = (await panelUp())!
  await waitFor('brain reconnected', () => bridge.connectedClients === 1, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await new Promise((r) => setTimeout(r, 1200))
  cookie = (await call('POST', '/login', { password })).headers.getSetCookie()[0]!.split(';')[0]!
  assert.deepEqual([alu().online, bridge.requestsOf('bot.spawn').length, saved().awayIdle], [false, spawns, true], (await logged()).join('\n'))

  // 4. A real person joins: it comes online (the body tells the brain about people joining even when it isn't online)
  bridge.playerJoin('Steve')
  await waitFor('it came back for Steve', () => alu().online, 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await untilLogged('Alu 自动上线了：Steve 进了服务器。')
  assert.equal(saved().awayIdle, false)
  // It doesn't go offline while people are there
  await new Promise((r) => setTimeout(r, 3600))
  assert.equal(alu().online, true)

  // 5. The owner clicks "Go offline" by hand: when people leave and come back after that, it doesn't come online
  //    either
  await call('POST', '/bot/despawn', {})
  assert.deepEqual([alu().online, saved().wantOnline, saved().awayIdle], [false, false, false])
  bridge.playerLeave('Steve')
  bridge.playerJoin('Steve')
  await new Promise((r) => setTimeout(r, 1200))
  assert.equal(alu().online, false)

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：主人让它用旁边的熔炉（身体不认识的机器）烧钢锭 → find_machines 照配方册认出它 → process_items 直接试，没放燃料所以没开工 → 它打开熔炉的界面自己看格子，把木炭 Shift 点进去，关掉 → 再试一次就烧出来了', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'], autoFinishMs: 30 })
  const llm = new MockLlm()
  const talk = relayTalk()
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
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(path.join(tmp.dir, 'config.json'), JSON.stringify({ providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }], activeProviderId: 'mock' }), { mode: 0o600 })
  const packdata = path.join(tmp.dir, 'packdata')
  writePlanFixture(packdata)
  const brain = startBrain(tmp.dir, bridge, { packdata, talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))

  const lastText = (req: { body: any }): string => {
    const last = req.body.messages.at(-1)
    return (last.content as { type: string; text?: string; content?: unknown }[]).map((b) => (typeof b.text === 'string' ? b.text : typeof b.content === 'string' ? b.content : JSON.stringify(b.content))).join('\n')
  }
  const seen: string[] = []
  // Telling the owner: leave a sentence when it stops (which wakes the talk line; an ordinary report doesn't)
  const say = (message: string) => ({ text: message })
  const smelt = { name: 'process_items', input: { machine: FURNACE, recipe: R.furnaceSteel, rounds: 2 } }
  llm.fallback = (req) => {
    const text = lastText(req)
    seen.push(text)
    if (/Steve 私聊你：用旁边的熔炉/.test(text)) return { toolCalls: [{ name: 'find_machines', input: {} }] }
    // The furnace was recognized: try it right away by the recipe
    if (/other machine\(s\)/.test(text)) return { toolCalls: [smelt] }
    // It didn't start: open the GUI and look
    if (/任务 \w+（process）失败了/.test(text)) return { toolCalls: [{ name: 'open_screen', input: { at: FURNACE } }] }
    if (/^Screen "Furnace" is open/.test(text)) {
      // The charcoal is still in its own inventory: Shift-click it into the furnace; once it is in, close the GUI
      const mine = /^- slot (\d+): \d+× 木炭 /m.exec(text.slice(text.indexOf('Your own inventory')))
      return mine ? { toolCalls: [{ name: 'click_slot', input: { slot: Number(mine[1]), shift: true } }] } : { toolCalls: [{ name: 'close_screen', input: {} }] }
    }
    if (text === 'The screen is closed.') return { toolCalls: [smelt] }
    if (/任务 \w+（process）完成了/.test(text)) return say('钢锭烧好了。')
    return { text: '' }
  }

  bridge.whisper('Alu', 'Steve', '用旁边的熔炉把钢粉烧成钢锭')
  await waitFor('it reported the ingots done', () => bridge.commandLog.some((c) => c.command.includes('钢锭烧好了')), 30_000).catch((e) => assert.fail(`${e.message}\n${seen.join('\n---\n')}${diag()}`))

  // find_machines: the body has none, and this furnace was recognized by the recipe book
  const found = seen.find((x) => /other machine\(s\)/.test(x))!
  assert.match(found, new RegExp(`\\n- \\(${FURNACE.x},${FURNACE.y},${FURNACE.z}\\) "熔炉": runs "烧制" recipes$`))
  // Two process tasks: the body is given the machine's position and the ingredients worked out from the recipe,
  // without a programmed circuit
  const tasks = bridge.requestsOf('task.start').map((p) => p.task)
  assert.deepEqual(tasks, [
    { type: 'process', machine: FURNACE, inputs: [stack(P.steelDust, 2)], expect: [stack(P.steelIngot, 2)] },
    { type: 'process', machine: FURNACE, inputs: [stack(P.steelDust, 2)], expect: [stack(P.steelIngot, 2)] },
  ])
  assert.deepEqual([...alu.recent].reverse().map((task) => [task.type, task.state]), [['process', 'failed'], ['process', 'done']])
  // The reason it was given when the first one failed is the body's wording for "machines it doesn't know": nothing
  // inside changed
  assert.match(seen.find((x) => /（process）失败了/.test(x))!, /nothing inside it changed in 10 seconds/)
  // The GUI: it sees the furnace's own three slots (two that accept things, one output) and what is in its inventory;
  // it clicks the charcoal slot of its own inventory
  const opened = seen.find((x) => x.startsWith('Screen "Furnace" is open'))!
  assert.deepEqual(opened.split('\n').slice(1, 8), [
    'Its slots (3):',
    '- slots 0–1: empty (2)',
    '- slot 2 (OUTPUT: products appear here, nothing can be put in): empty',
    'Your own inventory (only the slots holding something):',
    '- slot 3: 2× 钢粉 [gregtech:gt.metaitem.01/2305]',
    '- slot 7: 1× 木炭 [minecraft:coal/1]',
    'Nothing on your cursor.',
  ])
  assert.deepEqual(bridge.requestsOf('screen.click'), [{ bot: 'Alu', slot: 7, shift: true }])
  assert.equal(bridge.requestsOf('screen.close').length, 1)
  // It worked: the steel ingots are carried, and the steel dust and charcoal are used up
  const has = (p: { id: string; meta: number }) => alu.inventory.filter((i) => i.id === p.id && i.meta === p.meta).reduce((n, i) => n + i.count, 0)
  assert.deepEqual([has(P.steelIngot), has(P.steelDust), has(CHARCOAL)], [2, 0, 0])

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：面板拿到的数据——模型还在想时状态里看得出是第几轮第几步；每次模型调用在日志里一条（用时、token、缓存命中、怎么结束的），它直接调的工具标着是哪一步的；例程是一条跟着更新的汇总加出错的那一步，每一步的明细翻得到；状态里两条线各一项，例程和身体挂在干活线下面', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(
    path.join(tmp.dir, 'config.json'),
    JSON.stringify({ panel: { password: 'preset-password-for-e2e' }, providers: [{ id: 'mock', label: '主力', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }], activeProviderId: 'mock' }),
    { mode: 0o600 },
  )
  const brain = startBrain(tmp.dir, bridge, { talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  const origin = await waitFor('panel address', () => /panel address: (http:\/\/127\.0\.0\.1:\d+)\//.exec(brain.output())?.[1], 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  let cookie = ''
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${origin}/api${route}`, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, json: (await res.json().catch(() => undefined)) as any, headers: res.headers }
  }
  cookie = (await call('POST', '/login', { password: 'preset-password-for-e2e' })).headers.getSetCookie()[0]!.split(';')[0]!
  const lines = async () => (await call('GET', '/status')).json.agents as any[]
  /** The work line's entry (the routine and the body hang below it). */
  const main = async () => (await lines()).find((a) => a.agent === 'work')
  /** Keeps asking for the state until it looks as wanted. */
  const until = async (what: string, ok: (agent: any) => boolean) => {
    let agent: any
    for (let n = 0; n < 100; n++) {
      agent = await main()
      if (ok(agent)) return agent
      await sleep(30)
    }
    return assert.fail(`the status never showed ${what}: ${JSON.stringify(agent)}${diag()}`)
  }

  // Nothing to do: both lines' models are idle, each the one chosen for it; there is no routine, and the body is
  // idle. The talk line's entry has no routine and no body
  const [talkIdle, idle] = await lines()
  assert.deepEqual([idle.agent, idle.name, idle.model.state, idle.model.provider, idle.model.model, idle.turn, idle.routine, idle.lastRoutine, idle.waitingAnswer, idle.lastReport], ['work', 'Alu', 'idle', '主力', 'claude-e2e', null, null, null, null, null])
  assert.deepEqual(idle.body, { online: true, task: null, queue: [] })
  assert.deepEqual([talkIdle.agent, talkIdle.title, talkIdle.model.state, talkIdle.model.provider, talkIdle.model.model, talkIdle.turn, 'routine' in talkIdle, 'body' in talkIdle], ['talk', '对话线', 'idle', 'talk', 'talk-e2e', null, false, false])
  assert.deepEqual([talkIdle.history, idle.history], [{ turns: 0, hasSummary: false, estimatedTokens: 0, threshold: 120000 }, { turns: 0, hasSummary: false, estimatedTokens: 0, threshold: 240000 }])

  // The routine: look at itself → a step with wrong arguments (an error) → walk somewhere (which the mock body ends
  // only when told, so it stays in this step)
  const code = `await tool('get_status')\nlog('看过了')\nawait tool('withdraw_items', { container: { x: 1 } })\nawait tool('go_to', { x: 40, z: 40 })\nreturn '到了'`
  llm.enqueue(
    // Step 1 thinks a little longer: meanwhile the state shows "thinking"
    { toolCalls: [{ name: 'get_status', input: {} }], usage: { input: 200, output: 20, cacheRead: 800 }, delayMs: 700 },
    { toolCalls: [{ name: 'start_routine', input: { code, name: '走一趟' } }], usage: { input: 300, output: 30 } },
    { text: '', usage: { input: 310, output: 5 } },
  )
  bridge.whisper('Alu', 'Steve', '去那边转一圈')

  // 1. The work line's model is thinking: which turn, which step, since when, and why this turn was started
  const thinking = await until('the model thinking', (a) => a.model.state === 'thinking')
  assert.deepEqual([thinking.model.step, thinking.model.purpose, thinking.turn.steps, thinking.turn.maxSteps, thinking.turn.about], [1, 'turn', 0, 60, '对话线交给你的（这一句是它写的）：去那边转一圈'])
  assert.equal(thinking.model.turn, thinking.turn.id)
  assert.ok(Math.abs(Date.now() - thinking.model.since) < 5000, JSON.stringify(thinking.model))

  // 2. The routine has reached the walking step: the state has all three separately: the model is idle, the routine
  //    is running (live counts, which step it is waiting for), the body is walking
  await waitFor('the routine is walking', () => bridge.bots.get('Alu')?.task?.type === 'goto', 10_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const walking = await until('the routine waiting for its task', (a) => a.model.state === 'idle' && a.routine?.waitingTask === 't1' && a.body.task?.id === 't1')
  assert.deepEqual(
    { id: walking.routine.id, name: walking.routine.name, status: walking.routine.status, calls: walking.routine.calls, tasks: walking.routine.tasks, errors: walking.routine.errors, limitMs: walking.routine.limitMs },
    { id: 'r1', name: '走一趟', status: 'running', calls: 3, tasks: 1, errors: 1, limitMs: 120 * 60_000 },
  )
  assert.match(walking.routine.waiting, /^go_to \{"x":40,"z":40\}$/)
  assert.deepEqual([walking.body.online, walking.body.task.type, walking.body.task.state, walking.body.queue], [true, 'goto', 'running', []])
  assert.deepEqual([walking.turn, walking.model.lastCall.ok, walking.model.lastCall.inputTokens], [null, true, 310])

  // 3. The log: this turn's three model calls each have an entry with duration, tokens, cache hits and how they
  //    ended; tools it called directly are marked with their step
  const log = (await call('GET', '/log')).json.entries as any[]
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
  assert.match(calls[0].text, /^第 1 步：\d+\.\d 秒，输入 1000（缓存命中 800） \/ 输出 20 token，要调 1 个工具$/)
  assert.match(calls[2].text, /^第 3 步：\d+\.\d 秒，输入 310 \/ 输出 5 token，说完了$/)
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
  assert.deepEqual(log.filter((e) => e.kind === 'relay').map((e) => [e.agent, e.turn, e.relay.type, e.relay.quotes, e.text]), [['talk', talkCalls[0].turn, 'tell', 1, '对话线 → 干活线：去那边转一圈']])
  assert.deepEqual(log.filter((e) => e.who === 'tell_worker').map((e) => [e.kind, e.agent, e.source]), [['tool_call', 'talk', 'model'], ['tool_result', 'talk', 'model']])

  // The routine's three calls don't have two entries each: there is one summary that keeps updating (running), plus
  // the step that failed; the entry for the start has the structured view
  const ofRun = log.filter((e) => e.runId === 'r1')
  assert.deepEqual(ofRun.map((e) => [e.kind, e.source, e.who ?? null, e.isError === true]), [
    ['info', 'routine', null, false],
    ['run', 'routine', null, false],
    ['tool_result', 'routine', 'withdraw_items', true],
  ])
  assert.deepEqual([ofRun[0].text, ofRun[0].detail, ofRun[0].run.status, ofRun[0].run.calls], ['例程 r1（走一趟）开始在后台跑。', code, 'running', 0])
  assert.equal(ofRun[2].text, '[例程 r1 #2] Invalid arguments for withdraw_items: items is required; container.y is required; container.z is required')
  const summaryId = ofRun[1].id
  assert.deepEqual([ofRun[1].run.id, ofRun[1].run.kind, ofRun[1].run.name, ofRun[1].run.status], ['r1', 'routine', '走一趟', 'running'])

  // 4. It arrived: the routine finishes. The summary becomes final in place (with the same id), and there is another
  //    entry for the end
  llm.enqueue({ text: '', usage: { input: 400, output: 3 } })
  bridge.completeTask('Alu')
  const done = await until('the routine finished', (a) => a.lastRoutine?.status === 'done' && a.model.state === 'idle' && a.turn === null && a.model.lastCall?.inputTokens === 400)
  assert.deepEqual([done.routine, done.lastRoutine.calls, done.lastRoutine.tasks, done.lastRoutine.errors, done.lastRoutine.ending, done.lastRoutine.endingText, done.body.task], [null, 3, 1, 1, 'the program finished', '程序跑到头了', null])
  const later = (await call('GET', '/log')).json.entries as any[]
  const summary = later.filter((e) => e.kind === 'run')
  assert.deepEqual(summary.map((e) => [e.id, e.run.status, e.run.calls, e.run.tasks, e.run.errors, typeof e.run.endedAt]), [[summaryId, 'done', 3, 1, 1, 'number']])
  assert.match(summary[0].text, /^例程 r1（走一趟）：跑完了，调了 3 次工具，开了 1 个任务，1 次出错，\d+ 秒$/)
  const ended = later.filter((e) => e.runId === 'r1').at(-1)
  assert.deepEqual([ended.kind, ended.source, ended.text, ended.run.status, ended.run.calls], ['info', 'routine', '例程 r1（走一趟）跑完了：调了 3 次工具，开了 1 个任务', 'done', 3])

  // 5. The details of each step can be read page by page for a run (arguments, full results, durations, tasks
  //    started)
  const runs = (await call('GET', '/runs')).json.runs as any[]
  assert.deepEqual(runs.map((r) => [r.id, r.kind, r.name, r.status, r.calls, r.tasks, r.errors]), [['r1', 'routine', '走一趟', 'done', 3, 1, 1]])
  assert.equal(runs[0].file, summary[0].run.file)
  const first = (await call('GET', `/runs/records?file=${encodeURIComponent(runs[0].file)}&limit=3`)).json
  assert.deepEqual([first.file, first.total, first.next], [runs[0].file, 6, 3])
  assert.deepEqual(first.records.map((r: any) => [r.t, r.tool ?? r.text ?? r.name]), [['start', '走一趟'], ['call', 'get_status'], ['log', '看过了']])
  assert.equal(first.records[0].code, code)
  assert.match(first.records[1].text, /^Alu: online in overworld \(dim 0\) at block \(10,64,-4\), health 20\/20, food 20\nHolding: /)
  // Read the next page; it can also be found by number (the most recent run with that number)
  const rest = (await call('GET', `/runs/records?id=r1&after=${first.next}`)).json
  assert.deepEqual([rest.total, rest.next], [6, 6])
  assert.deepEqual(
    rest.records.map((r: any) => (r.t === 'call' ? [r.n, r.tool, r.ok, r.input, r.task ?? null] : r.t === 'end' ? [r.status, r.calls, r.tasks, r.errors, r.value] : r.t)),
    [
      [2, 'withdraw_items', false, { container: { x: 1 } }, null],
      [3, 'go_to', true, { x: 40, z: 40 }, 't1'],
      ['done', 3, 1, 1, '到了'],
    ],
  )
  assert.equal((await call('GET', '/runs/records?id=r9')).status, 404)

  // 6. Paging back through the log: the entries right before a given one, in unchanged order; at the very beginning
  //    more is false
  const ids = later.map((e) => e.id)
  const page = (await call('GET', `/log?before=${ids[5]}&limit=3`)).json
  assert.deepEqual([page.entries.map((e: any) => e.id), page.more], [ids.slice(2, 5), true])
  assert.deepEqual((await call('GET', `/log?before=${ids[2]}&limit=50`)).json, { entries: later.slice(0, 2), more: false })
  // Following it forward: only new entries; more is true when they don't fit into one answer
  const tail = (await call('GET', `/log?after=${ids[ids.length - 3]}`)).json
  assert.deepEqual([tail.entries.map((e: any) => e.id), tail.more], [ids.slice(-2), false])
  assert.deepEqual([(await call('GET', '/log?after=0&limit=2')).json.entries.map((e: any) => e.id), (await call('GET', '/log?after=0&limit=2')).json.more], [ids.slice(-2), true])

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：带着只有一条线时留下的数据目录启动 → 配置自动补上对话线的那几项、原文件留底、改过的旧人设清空并在日志里说明；老历史和任务的事归干活线，排着的那句聊天归对话线；之后两条线照常干活', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  // After the upgrade both lines use the one model that was chosen by default: the same API answers by "which line
  // sent this": the talk line only relays, the work line answers with a sentence
  const llm = new MockLlm()
  const relay = talkRelay({ whisperTo: 'Steve' })
  llm.fallback = (req) => {
    if (isTalkLine(req)) return relay(req)
    const last = JSON.stringify(req.body.messages.at(-1))
    return /圆石也放进去/.test(last) ? { text: '圆石也放进去了。' } : { text: '' }
  }
  await bridge.start()
  await llm.start()
  // Data from before the upgrade: a version 2 config (with a persona changed by the owner), a history of one turn
  // with say, and an unprocessed chat message and finished task in the queue
  const oldConfig = JSON.stringify({
    version: 2,
    panel: { password: 'preset-password-for-e2e' },
    bot: { name: 'Alu', systemPrompt: '你是 {{name}}。玩家只能看到你用 say 说的话。干活靠任务。', limits: { maxSteps: 40, historyTokenThreshold: 180_000 } },
    providers: [{ id: 'mock', label: '主力', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', models: [{ id: 'm1', name: 'claude-e2e', label: '' }] }],
    activeProviderId: 'mock',
    activeModelId: 'm1',
  })
  fs.writeFileSync(path.join(tmp.dir, 'config.json'), oldConfig, { mode: 0o600 })
  const oldHistory = {
    summary: '',
    nextTurnId: 8,
    turns: [
      {
        id: 7,
        startedAt: Date.now() - 3_600_000,
        messages: [
          { role: 'user', content: [{ type: 'text', text: '[需要你处理的事]\n[10:00:00] Steve 说：Alu 把土放进箱子' }] },
          { role: 'assistant', content: [{ type: 'tool_call', id: 'old1', name: 'say', input: { message: '好' } }] },
          { role: 'user', content: [{ type: 'tool_result', toolCallId: 'old1', content: 'Said in public chat.' }] },
        ],
      },
    ],
  }
  fs.writeFileSync(path.join(tmp.dir, 'history.json'), JSON.stringify(oldHistory), { mode: 0o600 })
  const now = Date.now()
  fs.writeFileSync(
    path.join(tmp.dir, 'agent-state.json'),
    JSON.stringify({
      tracked: [],
      endedSeen: ['t7'],
      queue: [
        { type: 'chat', time: now, player: 'Steve', message: 'Alu 圆石也放进去', isBot: false },
        { type: 'task_ended', time: now, task: { id: 't7', type: 'deposit', state: 'done', result: { moved: 64 } } },
      ],
    }),
    { mode: 0o600 },
  )
  const brain = startBrain(tmp.dir, bridge)
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  const origin = await waitFor('panel address', () => /panel address: (http:\/\/127\.0\.0\.1:\d+)\//.exec(brain.output())?.[1], 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  let cookie = ''
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${origin}/api${route}`, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, json: (await res.json().catch(() => undefined)) as any, headers: res.headers }
  }
  cookie = (await call('POST', '/login', { password: 'preset-password-for-e2e' })).headers.getSetCookie()[0]!.split(';')[0]!

  // 1. The queued chat message goes to the talk line, which hands it to the work line; what the work line says when
  //    done is told to the owner by the talk line
  await waitFor('the owner was told', () => bridge.commandLog.some((c) => c.command === 'tell Steve 圆石也放进去了。'), 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const talkSaw = llm.requests.filter(isTalkLine).map((r) => JSON.stringify(r.body.messages))
  const workSaw = llm.requests.filter((r) => !isTalkLine(r)).map((r) => JSON.stringify(r.body.messages))
  // The talk line starts with an empty history: the first time it sees only that chat message, neither the old
  // history nor the task event
  assert.equal(llm.requests.filter(isTalkLine)[0]!.body.messages.length, 1)
  assert.match(talkSaw[0]!, /大脑刚重启过/)
  assert.match(talkSaw[0]!, /Steve 说：Alu 圆石也放进去/)
  assert.equal(talkSaw.some((x) => x.includes('把土放进箱子') || x.includes('任务 t7')), false)
  // The work line continues the old history: it has the turn from before the upgrade in which it spoke with say; the
  // end of the task is its business; and it is told where this history comes from
  assert.ok(workSaw[0]!.includes('Alu 把土放进箱子') && workSaw[0]!.includes('"name":"say"'), workSaw[0])
  assert.ok(workSaw.some((x) => /任务 t7（deposit）完成了/.test(x)))
  assert.ok(workSaw.some((x) => x.includes('大脑升级过：从现在起“跟人说话”和“操作身体干活”分成了两条线，你是干活线。')))
  // The work line's list doesn't have say any more
  assert.equal(llm.requests.filter((r) => !isTalkLine(r)).some((r) => (r.body.tools as { name: string }[]).some((x) => x.name === 'say')), false)

  // 2. The config: the talk line's fields were added (the same as what was chosen before), the old limit is the work
  //    line's; a copy of the original file was kept; the old persona was cleared
  const saved = JSON.parse(fs.readFileSync(path.join(tmp.dir, 'config.json'), 'utf8'))
  assert.deepEqual([saved.version, saved.activeProviderId, saved.activeModelId, saved.talkProviderId, saved.talkModelId], [3, 'mock', 'm1', 'mock', 'm1'])
  assert.deepEqual([saved.bot.limits.maxSteps, saved.bot.limits.historyTokenThreshold, saved.bot.limits.talkMaxSteps, saved.bot.limits.talkHistoryTokenThreshold, saved.bot.systemPrompt], [40, 180_000, 20, 120_000, ''])
  assert.equal(fs.readFileSync(path.join(tmp.dir, 'config.json.v2.bak'), 'utf8'), oldConfig)
  assert.equal(fs.statSync(path.join(tmp.dir, 'config.json.v2.bak')).mode & 0o777, 0o600)
  // The talk line uses the new default speaking style and not the old persona
  const talkSystem = JSON.stringify(llm.requests.filter(isTalkLine)[0]!.body.system)
  assert.ok(talkSystem.includes('你写的字只有主人在面板上看得到') && !talkSystem.includes('玩家只能看到你用 say 说的话'))

  // 3. The log tells both; in the state each line has a history of its own
  const log = ((await call('GET', '/log')).json.entries as { kind: string; text: string }[]).map((e) => e.text)
  assert.ok(log.some((text) => text.startsWith('大脑升级：从这次启动起分成对话线和干活线。')), log.join('\n'))
  assert.ok(log.some((text) => /^配置升级：原来面板上改过的人设提示词是分成对话线、干活线之前的整段核心提示词.*留在 .*config\.json\.v2\.bak 的 bot\.systemPrompt 里/.test(text)), log.join('\n'))
  const [talkState, workState] = (await call('GET', '/status')).json.agents
  assert.ok(talkState.history.turns >= 1 && workState.history.turns >= 2, JSON.stringify([talkState.history, workState.history]))
  assert.equal(workState.history.threshold, 180_000)

  // 4. Start once more: it isn't treated as an upgrade again, the copy isn't touched, and it isn't said again
  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
  for (const name of ['talk-state.json', 'talk-history.json', 'history.json', 'agent-state.json']) assert.ok(fs.existsSync(path.join(tmp.dir, name)), name)
  const again = startBrain(tmp.dir, bridge)
  t.onTestFinished(() => {
    if (again.child.exitCode === null) again.child.kill('SIGKILL')
  })
  const origin2 = await waitFor('panel address after the restart', () => /panel address: (http:\/\/127\.0\.0\.1:\d+)\//.exec(again.output())?.[1], 15_000)
  const res = await fetch(`${origin2}/api/login`, { method: 'POST', headers: { origin: origin2, 'content-type': 'application/json' }, body: JSON.stringify({ password: 'preset-password-for-e2e' }) })
  const cookie2 = res.headers.getSetCookie()[0]!.split(';')[0]!
  const page2 = (await (await fetch(`${origin2}/api/log`, { headers: { cookie: cookie2 } })).json()) as { entries: { text: string }[] }
  const log2 = page2.entries.map((e) => e.text)
  assert.equal(log2.filter((text) => text.startsWith('大脑升级：')).length, 1)
  assert.equal(log2.filter((text) => text.startsWith('配置升级：')).length, 1)
  again.child.kill('SIGTERM')
  assert.equal(await again.exited, 0)
})

it('端到端：主人说模具在流体固化器的覆盖板里 → 它搜库存搜到“在那台机器西面的覆盖板里” → 照结果里写的容器（带着面和“蹲着”）去取 → 模具到了身上；它再看那台机器，罐里的流体和各面的覆盖板都看得到，还能把机器自己存的全部数据调出来', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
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
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(path.join(tmp.dir, 'config.json'), JSON.stringify({ providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }], activeProviderId: 'mock' }), { mode: 0o600 })
  const brain = startBrain(tmp.dir, bridge, { talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const seen = (n: number): string => {
    const last = llm.requests[n]!.body.messages.at(-1)
    return (last.content as { type: string; text?: string; content?: unknown }[]).map((b) => (typeof b.text === 'string' ? b.text : typeof b.content === 'string' ? b.content : JSON.stringify(b.content))).join('\n')
  }

  llm.enqueue(
    { toolCalls: [{ name: 'find_in_storage', input: { items: [{ id: GT, meta: 32322 }], radius: 32 } }] },
    // The container to fetch from is written as in the line that was found
    { toolCalls: [{ name: 'withdraw_items', input: { container: { ...SOLIDIFIER, side: 'west', sneak: true }, items: [{ id: GT, meta: 32322, count: 1 }] } }] },
    { toolCalls: [{ name: 'inspect_block', input: SOLIDIFIER }, { name: 'inspect_block', input: { ...SOLIDIFIER, detail: true } }] },
    { text: '模具拿到了。' },
  )
  bridge.whisper('Alu', 'Steve', '模具（环）在流体固化器的覆盖板里，拿出来')
  await waitFor('told the owner', () => bridge.commandLog.some((c) => c.command.includes('模具拿到了')), 15_000).catch((e) => assert.fail(`${e.message}\n${llm.requests.map((_, n) => seen(n)).join('\n---\n')}${diag()}`))

  // The line found: which machine, which side, which cover, and the container to fetch it with
  assert.match(seen(1), /\n {2}- \(20,65,-8\) Basic Fluid Solidifier, in the cover "Basic Item Holder" on its west face: 1 — container \{x: 20, y: 65, z: -8, side: "west", sneak: true\}\n/)
  // The fetch task the body received has the side and "sneaking"; the mold really went from the cover into the
  // inventory
  assert.deepEqual(bridge.requestsOf('task.start').map((p) => p.task), [{ type: 'withdraw', container: { ...SOLIDIFIER, side: 'west', sneak: true }, items: [{ id: GT, meta: 32322, count: 1 }] }])
  assert.equal(bridge.bots.get('Alu')!.inventory.filter((i) => i.id === GT && i.meta === 32322).reduce((n, i) => n + i.count, 0), 1)
  assert.deepEqual(bridge.machines[0]!.covers![0]!.items, [])
  // Looking at the machine again after fetching: the fluid in its tank, and the cover on its west side (now empty);
  // with detail also what it says itself and all the data it stores
  const looked = seen(3)
  assert.match(looked, /\(20,65,-8\): gregtech:gt\.blockmachines "Basic Fluid Solidifier" \[solid, tileEntity, inventory\] hardness 2\ntank: 144 of 16000 mB Molten Steel \[fluid molten\.steel\]\ncover on its west face: Basic Item Holder \[gregtech:gt\.metaitem\.01\/32380\], 0\/9 slots used: empty\n/)
  assert.match(looked, /What it says of itself \(as to a scanner\):\n {2}Fluid Solidifier\n {2}Progress: 0 s \/ 0 s\nIts own saved data, whole \(class gregtech\.api\.metatileentity\.BaseMetaTileEntity\); the keys are its internal names, the values raw:\n {2}mActive: 0\n {2}mFluid: \{"FluidName":"molten\.steel","Amount":144\}\n {2}gt\.covers: \[\{"side":4,"items":\[\{"item":"gregtech:gt\.metaitem\.01","meta":32322,"count":1,"name":"Mold \(Ring\)"\}\]\}\]/)

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：压缩机的物品自动输出开着，做出的钢块全进了下面的输入总线（意见簿：两个 bot 都报过“机器转了却取不出”）→ 加工算做成，结果里写着做了几个、现在在哪 → 它从那个总线里取回来', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
  const GT = 'gregtech:gt.metaitem.01'
  const BLOCK = { id: 'gregtech:gt.blockmetal6', meta: 13, name: 'Block of Steel' }
  const COMPRESSOR = { x: 10, y: 65, z: -8 }
  const BUS = { x: 10, y: 64, z: -8, name: 'Input Bus (LV)' }
  bridge.recipeBook.push({ ...BLOCK, machines: [{ machine: 'Compressor', tier: 'ULV', eut: 2, seconds: 5.6, inputs: [{ id: GT, meta: 11305, name: 'Steel Ingot', count: 9 }], outputs: [{ ...BLOCK, count: 1 }] }] })
  bridge.machines = [{ ...COMPRESSOR, name: 'Basic Compressor', recipes: 'Compressor', tier: 'LV', inputSlots: 1, storedEU: 2048, inputVoltage: 32, itemAutoOutput: { side: 'down', to: BUS } }]
  bridge.containers.push({ ...BUS, id: 'gregtech:gt.blockmachines', slots: 1, items: [] })
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(path.join(tmp.dir, 'config.json'), JSON.stringify({ providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }], activeProviderId: 'mock' }), { mode: 0o600 })
  const brain = startBrain(tmp.dir, bridge, { talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const alu = bridge.bots.get('Alu')!
  alu.inventory = [{ slot: 0, id: GT, meta: 11305, count: 54, name: 'Steel Ingot' }]
  const seen = (n: number): string => {
    const last = llm.requests[n]!.body.messages.at(-1)
    return (last.content as { type: string; text?: string; content?: unknown }[]).map((b) => (typeof b.text === 'string' ? b.text : typeof b.content === 'string' ? b.content : JSON.stringify(b.content))).join('\n')
  }
  const all = () => llm.requests.map((_, n) => seen(n)).join('\n---\n')

  // 1. 54 steel ingots into the compressor
  llm.enqueue({ toolCalls: [{ name: 'process_items', input: { machine: COMPRESSOR, inputs: [{ id: GT, meta: 11305, count: 54 }] } }] }, { text: '' })
  bridge.whisper('Alu', 'Steve', '把钢锭压成钢块')
  await waitFor('the first turn ended', () => llm.requests.length === 2, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))

  // 2. Done: the task is "done", and the result says that 6 were made, one was not taken back, and it is in the input
  //    bus below. It fetches it from the position in the result and says a sentence afterwards
  llm.enqueue(
    { toolCalls: [{ name: 'withdraw_items', input: { container: { x: BUS.x, y: BUS.y, z: BUS.z }, items: [{ id: BLOCK.id, meta: BLOCK.meta, count: 6 }] } }] },
    { text: '' },
    { text: '做好了 6 个钢块，压缩机把它们推进了下面的输入总线，我取回来了。' },
  )
  bridge.completeTask('Alu')
  await waitFor('told the owner', () => bridge.commandLog.some((c) => c.command.includes('我取回来了')), 15_000).catch((e) => assert.fail(`${e.message}\n${all()}${diag()}`))
  const text = all()
  assert.match(text, /任务 t1（process）完成了。 结果：put 54 item\(s\) into the machine; it finished 6 round\(s\) of a recipe, making 6× gregtech:gt\.blockmetal6\/13 "Block of Steel" in all; net inventory gain: none; nearby containers gained matching items: 6× gregtech:gt\.blockmetal6\/13 "Block of Steel" in "Input Bus \(LV\)" at \(10,64,-8\), against the down face of the machine; AUTO-OUTPUT of items on: output face down, facing Input Bus \(LV\) at \(10,64,-8\); freeSlots \d+/)
  assert.equal(alu.inventory.filter((i) => i.id === BLOCK.id && i.meta === BLOCK.meta).reduce((n, i) => n + i.count, 0), 6)
  assert.deepEqual(bridge.containers.find((c) => c.x === BUS.x && c.y === BUS.y && c.z === BUS.z)!.items, [])

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：钢板在流体提取机里化成了熔融钢，隔壁的固化器却是空的 → 加工的结果告诉它“做成了，产物是流体，在提取机的罐里” → 它打开提取机的界面，看到“流体自动输出”关着，按开 → 再看固化器，罐里有熔融钢了', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  const talk = relayTalk()
  const GT = 'gregtech:gt.metaitem.01'
  // Two adjacent machines, both within its reach
  const EXTRACTOR = { x: 10, y: 64, z: -8 }
  const SOLIDIFIER = { x: 11, y: 64, z: -8 }
  const PANEL = 'basicmachine.fluidextractor.tier.02'
  bridge.machines = [
    {
      ...EXTRACTOR, name: 'Basic Fluid Extractor', recipes: 'Fluid Extractor', tier: 'LV', inputSlots: 1, storedEU: 4000, inputVoltage: 32,
      tanks: [{ capacity: 16000 }],
      // A steel plate melts into 144 mB of molten steel; the fluid auto output is off (when on, it flows into the
      // solidifier next to it)
      melts: [{ id: GT, meta: 17305, fluid: 'molten.steel', name: 'Molten Steel', mb: 144 }],
      controls: [
        { panel: PANEL, key: 'fluidAutoOutput:0', kind: 'switch', value: false },
        { panel: PANEL, key: 'powerfail:0', kind: 'switch', value: false, readOnly: true },
      ],
      autoOutputTo: SOLIDIFIER,
    },
    { ...SOLIDIFIER, name: 'Basic Fluid Solidifier', recipes: 'Fluid Solidifier', tier: 'LV', inputSlots: 1, storedEU: 4000, inputVoltage: 32, tanks: [{ capacity: 16000 }] },
  ]
  await bridge.start()
  await llm.start()
  await talk.start()
  fs.writeFileSync(path.join(tmp.dir, 'config.json'), JSON.stringify({ providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }], activeProviderId: 'mock' }), { mode: 0o600 })
  const brain = startBrain(tmp.dir, bridge, { talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const alu = bridge.bots.get('Alu')!
  alu.inventory = [{ slot: 0, id: GT, meta: 17305, count: 2, name: 'Steel Plate' }]
  const seen = (n: number): string => {
    const last = llm.requests[n]!.body.messages.at(-1)
    return (last.content as { type: string; text?: string; content?: unknown }[]).map((b) => (typeof b.text === 'string' ? b.text : typeof b.content === 'string' ? b.content : JSON.stringify(b.content))).join('\n')
  }
  const all = () => llm.requests.map((_, n) => seen(n)).join('\n---\n')

  // 1. Put the two steel plates into the fluid extractor
  llm.enqueue({ toolCalls: [{ name: 'process_items', input: { machine: EXTRACTOR, inputs: [{ id: GT, meta: 17305, count: 2 }] } }] }, { text: '' })
  bridge.whisper('Alu', 'Steve', '把这两个钢板做成钢环')
  await waitFor('the first turn ended', () => llm.requests.length === 2, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))

  // 2. Processing is done: no items came out, and the tank has molten steel: the task is "done", and the result says
  //    that the product is a fluid, where it is and how much.
  //    Next it opens the extractor's GUI → turns on "fluid auto output" → closes the GUI and looks at the solidifier
  //    → reports
  llm.enqueue(
    { toolCalls: [{ name: 'open_screen', input: { at: EXTRACTOR } }] },
    { toolCalls: [{ name: 'use_control', input: { key: 'fluidAutoOutput' } }] },
    { toolCalls: [{ name: 'close_screen', input: {} }, { name: 'inspect_block', input: SOLIDIFIER }] },
    { text: '熔融钢已经到固化器了。' },
  )
  bridge.completeTask('Alu')
  await waitFor('told the owner', () => bridge.commandLog.some((c) => c.command.includes('熔融钢已经到固化器了')), 15_000).catch((e) => assert.fail(`${e.message}\n${all()}${diag()}`))

  const text = all()
  assert.match(text, /任务 t1（process）完成了。 结果：put 2 item\(s\) into the machine; net inventory gain: none; tank stock at end: 288 of 16000 mB Molten Steel \[fluid molten\.steel\]; freeSlots 36/)
  // What the GUI has besides slots: the switch that is off, the one only for display, the tank slot
  assert.match(text, /Its controls besides slots \(3; the names are the screen's own, use_control works them\):\non panel "basicmachine\.fluidextractor\.tier\.02":\n- fluidAutoOutput:0 \[switch\]: off\n- powerfail:0 \[switch, display only\]: off\n- auto_sync:tank:0 \[fluid slot\]: 288 of 16000 mB Molten Steel \[fluid molten\.steel\]; gives to a fluid container on your cursor\n/)
  // The body received exactly "press this control"; after that the switch is on and the extractor's tank is empty
  assert.deepEqual(bridge.requestsOf('screen.press'), [{ bot: 'Alu', key: 'fluidAutoOutput' }])
  assert.match(text, /- fluidAutoOutput:0 \[switch\]: on\n- powerfail:0 \[switch, display only\]: off\n- auto_sync:tank:0 \[fluid slot\]: empty \(holds up to 16000 mB\); gives to a fluid container on your cursor\n/)
  // The solidifier's tank now has molten steel (what it saw itself, and what really happened in the mock game)
  assert.match(text, /\(11,64,-8\): gregtech:gt\.blockmachines "Basic Fluid Solidifier" \[solid, tileEntity, inventory\] hardness 2\ntank: 288 of 16000 mB Molten Steel \[fluid molten\.steel\]/)
  assert.deepEqual(bridge.machines.map((m) => m.tanks!.map((tank) => tank.amount ?? 0)), [[0], [288]])
  assert.equal(alu.inventory.some((i) => i.id === GT && i.meta === 17305), false)

  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('端到端：主人在面板上给在线的它改名 → 身体让它用新名字重新上线，还是同一个玩家（uuid 不变）→ 大脑不把这次下线当成“被弄下线”，它在线、知道自己换了名字，之后上线、下线都用新名字', async (t) => {
  const tmp = tmpDir('aiplayer-e2e-')
  const bridge = new MockBridge({ bots: ['Alu'] })
  const llm = new MockLlm()
  llm.fallback = () => ({ text: '' })
  const talk = relayTalk()
  await bridge.start()
  await llm.start()
  await talk.start()
  const password = 'e2e-panel-password'
  fs.writeFileSync(
    path.join(tmp.dir, 'config.json'),
    JSON.stringify({
      providers: [{ id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e' }],
      activeProviderId: 'mock',
      bot: { name: 'Alu', wantOnline: true },
      panel: { password },
    }),
    { mode: 0o600 },
  )
  const brain = startBrain(tmp.dir, bridge, { talk })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    await llm.stop()
    await talk.stop()
    tmp.cleanup()
  })
  const diag = () => `\n--- brain output ---\n${brain.output()}`
  const saved = () => JSON.parse(fs.readFileSync(path.join(tmp.dir, 'config.json'), 'utf8')).bot as { name: string; wantOnline: boolean }
  const origin = await waitFor('the panel address', () => /panel address: (http:\/\/127\.0\.0\.1:\d+)\//.exec(brain.output())?.[1], 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  let cookie = ''
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${origin}/api${route}`, { method, headers: { ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
    const json: any = await res.json().catch(() => undefined)
    assert.equal(res.status, 200, `${method} ${route} → ${res.status} ${JSON.stringify(json)}${diag()}`)
    return { json, headers: res.headers }
  }
  /** Asks until the answer is true; the panel is asked over HTTP, so the check is async. */
  const until = async (what: string, probe: () => Promise<boolean>, detail: () => Promise<string> = async () => '') => {
    for (let i = 0; i < 200; i++) {
      if (await probe()) return
      await sleep(50)
    }
    assert.fail(`timed out waiting for ${what}\n${await detail()}${diag()}`)
  }
  cookie = (await call('POST', '/login', { password })).headers.getSetCookie()[0]!.split(';')[0]!
  await until('it is online', async () => (await call('GET', '/status')).json.agents[1].body.online === true)
  const uuid = bridge.bots.get('Alu')!.uuid

  const renamed = await call('PUT', '/bot', { name: 'Lua' })
  assert.deepEqual(renamed.json.game, { state: 'applied', online: true, renamed: { was: 'Alu', name: 'Lua' } })
  assert.deepEqual([...bridge.bots.keys()], ['Lua'])
  assert.deepEqual([bridge.bots.get('Lua')!.uuid, bridge.bots.get('Lua')!.online], [uuid, true])
  // Going offline in order to come back online doesn't count as "taken offline": the owner's choice is still "online"
  assert.deepEqual([saved().name, saved().wantOnline], ['Lua', true])
  const logged = async () => ((await call('GET', '/log')).json.entries as { text: string }[]).map((e) => e.text)
  await until('the rejoin under the new name reached it', async () => (await logged()).includes('你用新名字 Lua 重新上线了（原来叫 Alu）；你还是同一个玩家'), async () => (await logged()).join('\n'))
  assert.equal((await logged()).some((x) => x.includes('被弄下线了')), false)
  const status = (await call('GET', '/status')).json
  assert.deepEqual([status.agents[1].name, status.agents[1].body.online], ['Lua', true])

  // Going online and offline on the panel afterwards concerns the player with the new name, and no extra one called
  // Alu appears
  await call('POST', '/bot/despawn', {})
  await call('POST', '/bot/spawn', {})
  assert.deepEqual(bridge.requestsOf('bot.despawn').at(-1), { bot: 'Lua' })
  assert.deepEqual(bridge.requestsOf('bot.spawn').at(-1), { name: 'Lua' })
  assert.deepEqual([...bridge.bots.keys()], ['Lua'])
})
