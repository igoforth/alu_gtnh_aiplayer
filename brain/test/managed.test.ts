// Managed mode (src/managed.ts): the real src/main.ts as a child process, started the way the game server's mod
// starts it. The bridge token comes on standard input, the brain tells the body where its panel listens, and it shuts
// down when its standard input ends.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import { it } from 'vitest'
import type { TestContext } from 'vitest'
import { BridgeClient } from '../src/bridge/client.ts'
import type { HelloResult } from '../src/bridge/protocol.ts'
import { EXIT_CONFIG, Managed, ManagedStartError } from '../src/managed.ts'
import { sleep, tmpDir, waitFor } from './helpers.ts'
import { MockBridge } from './mock-bridge.ts'

const BRAIN_ROOT = path.resolve(import.meta.dirname, '..')

interface Brain {
  child: ChildProcess
  output: () => string
  exited: Promise<number | null>
}

function startBrain(dataDir: string, bridge: MockBridge, opts: { managed: boolean; tokenInEnv?: boolean; env?: Record<string, string> }): Brain {
  const env = { ...process.env }
  delete env.NODE_USE_ENV_PROXY
  delete env.AIPLAYER_BRIDGE_TOKEN
  delete env.AIPLAYER_BRIDGE_TOKEN_FILE
  delete env.AIPLAYER_MANAGED
  const child = spawn(process.execPath, ['--disable-sigusr1', 'src/main.ts'], {
    cwd: BRAIN_ROOT,
    env: {
      ...env,
      AIPLAYER_DATA_DIR: dataDir,
      AIPLAYER_PANEL_HOST: '127.0.0.1',
      AIPLAYER_PANEL_PORT: '0',
      AIPLAYER_BRIDGE_HOST: '127.0.0.1',
      AIPLAYER_BRIDGE_PORT: String(bridge.port),
      AIPLAYER_LANGUAGE: 'eng',
      AIPLAYER_PACKDATA: path.join(dataDir, 'no-packdata'),
      ...(opts.managed ? { AIPLAYER_MANAGED: '1' } : {}),
      ...(opts.tokenInEnv ? { AIPLAYER_BRIDGE_TOKEN: bridge.token } : {}),
      ...opts.env,
    },
    stdio: [opts.managed ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout!.on('data', (d: Buffer) => (out += d.toString()))
  child.stderr!.on('data', (d: Buffer) => (out += d.toString()))
  // The brain may be gone before the test writes to it
  child.stdin?.on('error', () => {})
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))
  return { child, output: () => out, exited }
}

async function setUp(
  t: TestContext,
  opts: { managed: boolean; tokenInEnv?: boolean; env?: Record<string, string>; prepare?: (dir: string, bridge: MockBridge) => { dataDir: string; env: Record<string, string> } },
): Promise<{ bridge: MockBridge; brain: Brain; dir: string; diag: () => string }> {
  const tmp = tmpDir('aiplayer-managed-')
  const bridge = new MockBridge()
  await bridge.start()
  const prepared = opts.prepare?.(tmp.dir, bridge)
  const brain = startBrain(prepared?.dataDir ?? tmp.dir, bridge, { ...opts, env: { ...opts.env, ...prepared?.env } })
  t.onTestFinished(async () => {
    if (brain.child.exitCode === null && brain.child.signalCode === null) brain.child.kill('SIGKILL')
    await brain.exited
    await bridge.stop()
    tmp.cleanup()
  })
  return { bridge, brain, dir: tmp.dir, diag: () => `\n--- brain output ---\n${brain.output()}` }
}

function panelPort(brain: Brain): number | undefined {
  const m = /panel address: http:\/\/127\.0\.0\.1:(\d+)\//.exec(brain.output())
  return m ? Number(m[1]) : undefined
}

it('managed: takes the token from standard input, connects, tells the body where the panel listens, and shuts down when standard input ends', async (t) => {
  const { bridge, brain, dir, diag } = await setUp(t, { managed: true })
  brain.child.stdin!.write(`${JSON.stringify({ token: bridge.token })}\n`)

  const ready = await waitFor('brain.ready', () => bridge.requests.find((r) => r.method === 'brain.ready'), 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  const port = panelPort(brain)
  assert.ok(port !== undefined && port > 0, `the panel is listening${diag()}`)
  assert.deepEqual(ready.params, { name: 'Alu', panel: { host: '127.0.0.1', port } })
  assert.equal(bridge.connectedClients, 1)
  // The token goes nowhere but to the bridge
  assert.ok(!brain.output().includes(bridge.token), 'the token is not printed')
  // Nor is the panel password it made on this first start: the game server keeps what a brain prints in a log file
  const password = (JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')) as { panel: { password: string } }).panel.password
  assert.ok(password.length >= 16 && !brain.output().includes(password), 'the panel password is not printed')
  assert.ok(brain.output().includes(`generated the panel password; it is panel.password in ${path.join(dir, 'config.json')}`), diag())

  // The parent goes away: the pipe ends, and the brain shuts down as it does on SIGTERM
  const closedAt = Date.now()
  brain.child.stdin!.end()
  const code = await Promise.race([brain.exited, new Promise<string>((resolve) => setTimeout(() => resolve('still running'), 6000))])
  assert.equal(code, 0, `exit code after standard input ended${diag()}`)
  assert.ok(Date.now() - closedAt < 6000)
  assert.match(brain.output(), /\[managed\] standard input ended/)
  assert.match(brain.output(), /shutting down/)
})

it('managed: a body from before managed mode answers unknown_method, and the brain carries on with one log line', async (t) => {
  const { bridge, brain, diag } = await setUp(t, { managed: true })
  bridge.managesBrains = false
  brain.child.stdin!.write(`${JSON.stringify({ token: bridge.token })}\n`)

  await waitFor('brain.ready', () => bridge.requests.some((r) => r.method === 'brain.ready'), 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await waitFor('the log line', () => /does not know brain\.ready/.test(brain.output()), 5000).catch((e) => assert.fail(`${e.message}${diag()}`))
  // After a reconnect it asks again and stays quiet about the same answer
  bridge.dropConnections()
  await waitFor('brain.ready after the reconnect', () => bridge.requests.filter((r) => r.method === 'brain.ready').length >= 2, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await waitFor('still connected', () => bridge.connectedClients === 1, 5000)
  assert.equal(brain.output().match(/does not know brain\.ready/g)?.length, 1, diag())
  assert.equal(brain.child.exitCode, null, `the brain keeps running${diag()}`)

  brain.child.stdin!.end()
  assert.equal(await brain.exited, 0)
})

it('managed: a squad member that is started again comes into the game, though the events it missed tell of the logout its body got when its brain last ended', async (t) => {
  const { bridge, brain, dir, diag } = await setUp(t, {
    managed: true,
    prepare: (dir, bridge) => {
      const dataDir = path.join(dir, 'member')
      fs.mkdirSync(dataDir)
      // Its last run heard everything up to here. Then the game server sent it out (squad.stop), or gave it up after
      // its brain kept ending: the body leaves the game, and the brain is not there to hear of it
      bridge.addBot('Alu', false)
      const heard = bridge.emit('bot.spawned', { bot: 'Alu' })
      bridge.emit('bot.despawned', { bot: 'Alu', reason: 'despawned' })
      fs.writeFileSync(path.join(dataDir, 'bridge-state.json'), JSON.stringify({ serverEpoch: bridge.epoch, lastSeq: heard }))
      return { dataDir, env: { AIPLAYER_SQUAD_DIR: path.join(dir, 'shared'), AIPLAYER_SQUAD_ROLE: 'member', AIPLAYER_IDENTITY: 'alu' } }
    },
  })
  brain.child.stdin!.write(`${JSON.stringify({ token: bridge.token })}\n`)

  await waitFor('the body is brought into the game', () => bridge.requests.some((r) => r.method === 'bot.spawn' && r.params.name === 'Alu'), 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.match(brain.output(), /resuming after seq \d+/, diag())
  const wantOnline = (): unknown => (JSON.parse(fs.readFileSync(path.join(dir, 'member', 'config.json'), 'utf8')) as { bot: { wantOnline: unknown } }).bot.wantOnline
  assert.equal(wantOnline(), true)

  // Taken out of the game while its brain runs, it stays out, as any bot does
  bridge.kick('Alu')
  await waitFor('the choice is offline', () => wantOnline() === false, 5000).catch((e) => assert.fail(`${e.message}${diag()}`))
  await sleep(500)
  assert.equal(bridge.requests.filter((r) => r.method === 'bot.spawn').length, 1)

  brain.child.stdin!.end()
  assert.equal(await brain.exited, 0, diag())
})

it('managed: a first line that is not a token line ends the start with exit code 78 and says why', async (t) => {
  const { bridge, brain, diag } = await setUp(t, { managed: true })
  brain.child.stdin!.write('{"password":"x"}\n')
  assert.equal(await brain.exited, EXIT_CONFIG, diag())
  assert.match(brain.output(), /cannot start in managed mode: the first line on standard input has no "token" string/)
  assert.equal(bridge.hellos.length, 0)
})

it('managed: standard input that ends without a token line ends the start with exit code 78 and says why', async (t) => {
  const { bridge, brain, diag } = await setUp(t, { managed: true })
  brain.child.stdin!.end()
  assert.equal(await brain.exited, EXIT_CONFIG, diag())
  assert.match(brain.output(), /cannot start in managed mode: standard input ended before the token line/)
  assert.equal(bridge.hellos.length, 0)
})

it('managed: a token in the environment is not used in place of the one on standard input', async (t) => {
  const { bridge, brain, diag } = await setUp(t, { managed: true, env: { AIPLAYER_BRIDGE_TOKEN: 'from-the-environment' } })
  brain.child.stdin!.write(`${JSON.stringify({ token: bridge.token })}\n`)
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.equal(bridge.hellos[0]!.token, bridge.token)
  brain.child.stdin!.end()
  assert.equal(await brain.exited, 0)
})

it('not managed: starts with the token from the environment and no standard input, never calls brain.ready, and stops on SIGTERM', async (t) => {
  const { bridge, brain, diag } = await setUp(t, { managed: false, tokenInEnv: true })
  await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  // Its standard input is /dev/null, which ends at once: that means nothing outside managed mode
  await sleep(1000)
  assert.equal(brain.child.exitCode, null, `the brain keeps running${diag()}`)
  assert.ok(!bridge.requests.some((r) => r.method === 'brain.ready'))
  assert.ok(!brain.output().includes('[managed]'))
  brain.child.kill('SIGTERM')
  assert.equal(await brain.exited, 0, diag())
})

it('the token line: read once whole or in pieces, and whatever follows it is dropped', async () => {
  const input = new PassThrough()
  let gone = 0
  const started = Managed.start({ input, parentGoneEarly: () => gone++, log: () => {} })
  input.write('{"tok')
  input.write('en":"abc123"}\n{"token":"other"}\n')
  const managed = await started
  assert.equal(managed.token, 'abc123')
  input.write('more\n')
  assert.equal(gone, 0)
  // The parent goes before the service is up: the early handler; a handler set afterwards runs at once
  input.end()
  await waitFor('the early handler', () => gone === 1)
  let late = 0
  managed.onParentGone(() => late++)
  assert.equal(late, 1)
  assert.equal(gone, 1)
})

it('the token line: refused when it is not JSON, has no usable token, is too long, or never comes', async () => {
  const start = (feed: (input: PassThrough) => void, timeoutMs?: number): Promise<Managed> => {
    const input = new PassThrough()
    const started = Managed.start({ input, parentGoneEarly: () => {}, log: () => {}, ...(timeoutMs !== undefined ? { timeoutMs } : {}) })
    feed(input)
    return started
  }
  const refused = async (feed: (input: PassThrough) => void, message: RegExp, timeoutMs?: number): Promise<void> => {
    await assert.rejects(start(feed, timeoutMs), (e) => e instanceof ManagedStartError && message.test(e.message))
  }
  await refused((i) => i.write('token=abc\n'), /is not JSON/)
  await refused((i) => i.write('{"token":42}\n'), /has no "token" string/)
  await refused((i) => i.write('{"token":""}\n'), /does not look like a bridge token/)
  await refused((i) => i.write('{"token":"two words"}\n'), /does not look like a bridge token/)
  await refused((i) => i.write(`{"token":"${'x'.repeat(5000)}"}\n`), /longer than 4096 bytes/)
  await refused((i) => i.end('{"token":"abc"}'), /ended before the token line/)
  await refused(() => {}, /no token line arrived on standard input within 30 ms/, 30)
})

it('hello: what the body says about the connection (role, managed, identity) is kept when it is well-formed, and absent otherwise', async (t) => {
  const bridge = new MockBridge()
  await bridge.start()
  const clients: BridgeClient[] = []
  t.onTestFinished(async () => {
    for (const c of clients) c.stop()
    await bridge.stop()
  })
  const hello = (): Promise<HelloResult> =>
    new Promise((resolve) => {
      const client = new BridgeClient({ address: () => ({ host: '127.0.0.1', port: bridge.port }), token: () => bridge.token, clientName: 'brain/test' })
      clients.push(client)
      client.onReady((ready) => resolve(ready.hello))
      client.start()
    })
  const plain = await hello()
  assert.ok(!('role' in plain) && !('managed' in plain) && !('identity' in plain))
  bridge.helloExtra = { role: 'member', managed: true, identity: 'beta' }
  assert.deepEqual(await hello(), { ...plain, role: 'member', managed: true, identity: 'beta' })
  bridge.helloExtra = { role: 'admin', managed: 'yes', identity: 7 }
  assert.deepEqual(await hello(), plain)
})

it('managed member: its config is made from its identity and the leader\'s settings, it joins the squad as that identity, and its body comes into the game whenever it connects', async (t) => {
  const { bridge, brain, dir, diag } = await setUp(t, {
    managed: true,
    prepare: (root) => {
      const leaderDir = path.join(root, 'bots', 'leader')
      const dataDir = path.join(root, 'bots', 'beta')
      fs.mkdirSync(leaderDir, { recursive: true })
      fs.mkdirSync(dataDir, { recursive: true })
      fs.writeFileSync(path.join(leaderDir, 'config.json'), JSON.stringify({ version: 3, bot: { name: 'Alpha', owners: ['Steve'], language: 'eng' } }))
      fs.writeFileSync(path.join(dataDir, 'identity.json'), JSON.stringify({ id: 'beta', name: 'Beta', job: 'Mines ores.', style: 'Gruff.', createdAt: 1 }))
      return { dataDir, env: { AIPLAYER_IDENTITY: 'beta', AIPLAYER_SEED_FROM: leaderDir, AIPLAYER_SQUAD_DIR: path.join(root, 'shared'), AIPLAYER_SQUAD_ROLE: 'member' } }
    },
  })
  bridge.helloExtra = { role: 'member', managed: true, identity: 'beta' }
  brain.child.stdin!.write(`${JSON.stringify({ token: bridge.token })}\n`)

  // Nobody pressed "Bring online": its brain running is the leader's summons
  const spawned = await bridge.waitForRequest('bot.spawn', () => true, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.equal(spawned.params.name, 'Beta')
  const config = JSON.parse(fs.readFileSync(path.join(dir, 'bots', 'beta', 'config.json'), 'utf8'))
  assert.deepEqual([config.bot.name, config.bot.job, config.bot.systemPrompt, config.bot.owners, config.bot.wantOnline], ['Beta', 'Mines ores.', 'Gruff.', ['Steve'], true])
  assert.match(brain.output(), /\[identity\] made the config of Beta from the leader's/)
  const db = new DatabaseSync(path.join(dir, 'shared', 'squad.db'))
  const row = db.prepare("SELECT role, identity FROM member WHERE name = 'Beta'").get()
  db.close()
  assert.deepEqual({ ...row }, { role: 'member', identity: 'beta' })

  // Thrown out of the game, it stays out until it connects again: then it is back
  await waitFor('it is in the game', () => [...bridge.bots.values()].some((b) => b.name === 'Beta' && b.online), 5000).catch((e) => assert.fail(`${e.message}${diag()}`))
  bridge.kick('Beta')
  await sleep(300)
  assert.equal(bridge.requestsOf('bot.spawn').length, 1)
  bridge.dropConnections()
  await waitFor('it came back in', () => bridge.requestsOf('bot.spawn').length === 2, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))

  brain.child.stdin!.end()
  assert.equal(await brain.exited, 0, diag())
})
