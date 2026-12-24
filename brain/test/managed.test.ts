// Managed mode (src/managed.ts): the real src/main.ts as a child process, started the way the game server's mod
// starts it. The bridge token comes on standard input, the brain tells the body where its panel listens, and it shuts
// down when its standard input ends.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import type { Writable } from 'node:stream'
import { it } from 'vitest'
import { BridgeClient } from '../src/bridge/client.ts'
import type { HelloResult } from '../src/bridge/protocol.ts'
import { EXIT_CONFIG, Managed, ManagedStartError } from '../src/managed.ts'
import { panelOrigin, spawnBrain } from './brain-process.ts'
import { sleep, testEnd, tmpDir, waitFor } from './helpers.ts'
import { MockBridge } from './mock-bridge.ts'

interface Setup {
  /** false: a brain run by hand, with no standard input. */
  managed?: boolean
  env?: NodeJS.ProcessEnv
  /** Makes its data directory below the test's, before the brain starts. */
  prepare?: (dir: string, bridge: MockBridge) => { dataDir: string; env: Record<string, string> }
}

async function setUp({ managed = true, env, prepare }: Setup = {}) {
  const { dir } = tmpDir('aiplayer-managed-')
  const bridge = new MockBridge()
  await bridge.start()
  testEnd.register(() => bridge.stop())
  const prepared = prepare?.(dir, bridge)
  const dataDir = prepared?.dataDir ?? dir
  const brain = spawnBrain(
    {
      AIPLAYER_DATA_DIR: dataDir,
      AIPLAYER_BRIDGE_PORT: String(bridge.port),
      AIPLAYER_LANGUAGE: 'eng',
      AIPLAYER_PACKDATA: path.join(dataDir, 'no-packdata'),
      ...(managed ? { AIPLAYER_MANAGED: '1' } : { AIPLAYER_BRIDGE_TOKEN: bridge.token }),
      ...env,
      ...prepared?.env,
    },
    { stdin: managed },
  )
  const { child, diag, until } = brain
  return {
    ...brain,
    bridge,
    dir,
    giveToken: () => child.stdin!.write(`${JSON.stringify({ token: bridge.token })}\n`),
    connected: () => until('bridge connected', () => bridge.connectedClients === 1, 15_000),
    /** Waits until this method was asked for the n-th time, and gives that request's parameters. */
    asked: (method: string, times = 1) => until(`${method} (${times})`, () => bridge.requestsOf(method)[times - 1], 15_000),
    config: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')),
    /** The parent goes away: the pipe ends, and the brain ends normally. */
    leave: async () => {
      child.stdin!.end()
      assert.equal(await brain.exited, 0, diag())
    },
  }
}

it('managed: takes the token from standard input, connects, tells the body where the panel listens, and shuts down when standard input ends', async () => {
  const { bridge, dir, diag, giveToken, asked, output, config, child, exited } = await setUp()
  giveToken()
  const ready = await asked('brain.ready')
  const port = Number(new URL(panelOrigin(output()) ?? assert.fail(`the panel is listening${diag()}`)).port)
  assert.ok(port > 0)
  assert.deepEqual(ready, { name: 'Alu', panel: { host: '127.0.0.1', port } })
  assert.equal(bridge.connectedClients, 1)
  // The token goes nowhere but to the bridge
  assert.ok(!output().includes(bridge.token), 'the token is not printed')
  // Nor is the panel password it made on this first start: the game server keeps what a brain prints in a log file
  const password = config().panel.password as string
  assert.ok(password.length >= 16 && !output().includes(password), 'the panel password is not printed')
  assert.ok(output().includes(`generated the panel password; it is panel.password in ${path.join(dir, 'config.json')}`), diag())

  // The parent goes away: the pipe ends, and the brain shuts down as it does on SIGTERM
  const closedAt = Date.now()
  child.stdin!.end()
  const code = await Promise.race([exited, new Promise<string>((resolve) => setTimeout(() => resolve('still running'), 6000))])
  assert.equal(code, 0, `exit code after standard input ended${diag()}`)
  assert.ok(Date.now() - closedAt < 6000)
  assert.match(output(), /\[managed\] standard input ended/)
  assert.match(output(), /shutting down/)
})

it('managed: a body from before managed mode answers unknown_method, and the brain carries on with one log line', async () => {
  const { bridge, child, output, diag, giveToken, asked, until, connected, leave } = await setUp()
  bridge.managesBrains = false
  giveToken()
  await asked('brain.ready')
  await until('the log line', () => /does not know brain\.ready/.test(output()))
  // After a reconnect it asks again and stays quiet about the same answer
  bridge.dropConnections()
  await asked('brain.ready', 2)
  await connected()
  assert.equal(output().match(/does not know brain\.ready/g)?.length, 1, diag())
  assert.equal(child.exitCode, null, `the brain keeps running${diag()}`)
  await leave()
})

it('managed: a squad member that is started again comes into the game, though the events it missed tell of the logout its body got when its brain last ended', async () => {
  const { bridge, output, diag, giveToken, until, config, leave } = await setUp({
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
  giveToken()
  await until('the body is brought into the game', () => bridge.requestsOf('bot.spawn').some((p) => p.name === 'Alu'), 15_000)
  assert.match(output(), /resuming after seq \d+/, diag())
  assert.equal(config().bot.wantOnline, true)

  // Taken out of the game while its brain runs, it stays out, as any bot does
  bridge.kick('Alu')
  await until('the choice is offline', () => config().bot.wantOnline === false)
  await sleep(500)
  assert.equal(bridge.requestsOf('bot.spawn').length, 1)
  await leave()
})

it.each<[string, (stdin: Writable) => void, RegExp]>([
  ['a first line that is not a token line', (stdin) => stdin.write('{"password":"x"}\n'), /cannot start in managed mode: the first line on standard input has no "token" string/],
  ['standard input that ends without a token line', (stdin) => stdin.end(), /cannot start in managed mode: standard input ended before the token line/],
])('managed: %s ends the start with exit code 78 and says why', async (_, feed, why) => {
  const { bridge, child, exited, output, diag } = await setUp()
  feed(child.stdin!)
  assert.equal(await exited, EXIT_CONFIG, diag())
  assert.match(output(), why)
  assert.equal(bridge.hellos.length, 0)
})

it('managed: a token in the environment is not used in place of the one on standard input', async () => {
  const { bridge, giveToken, connected, leave } = await setUp({ env: { AIPLAYER_BRIDGE_TOKEN: 'from-the-environment' } })
  giveToken()
  await connected()
  assert.equal(bridge.hellos[0]!.token, bridge.token)
  await leave()
})

it('not managed: starts with the token from the environment and no standard input, never calls brain.ready, and stops on SIGTERM', async () => {
  const { bridge, child, exited, output, diag, connected } = await setUp({ managed: false })
  await connected()
  // Its standard input is /dev/null, which ends at once: that means nothing outside managed mode
  await sleep(1000)
  assert.equal(child.exitCode, null, `the brain keeps running${diag()}`)
  assert.deepEqual(bridge.requestsOf('brain.ready'), [])
  assert.ok(!output().includes('[managed]'))
  child.kill('SIGTERM')
  assert.equal(await exited, 0, diag())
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

it('hello: what the body says about the connection (role, managed, identity) is kept when it is well-formed, and absent otherwise', async () => {
  const bridge = new MockBridge()
  await bridge.start()
  testEnd.register(() => bridge.stop())
  const hello = (): Promise<HelloResult> =>
    new Promise((resolve) => {
      const client = new BridgeClient({ address: () => ({ host: '127.0.0.1', port: bridge.port }), token: () => bridge.token, clientName: 'brain/test' })
      testEnd.register(() => client.stop())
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

it('managed member: its config is made from its identity and the leader\'s settings, it joins the squad as that identity, and its body comes into the game whenever it connects', async () => {
  const { bridge, dir, output, giveToken, asked, until, config: savedConfig, leave } = await setUp({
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
  giveToken()

  // Nobody pressed "Bring online": its brain running is the leader's summons
  assert.equal((await asked('bot.spawn')).name, 'Beta')
  const config = savedConfig()
  assert.deepEqual([config.bot.name, config.bot.job, config.bot.systemPrompt, config.bot.owners, config.bot.wantOnline], ['Beta', 'Mines ores.', 'Gruff.', ['Steve'], true])
  assert.match(output(), /\[identity\] made the config of Beta from the leader's/)
  const db = new DatabaseSync(path.join(dir, 'shared', 'squad.db'))
  const row = db.prepare("SELECT role, identity FROM member WHERE name = 'Beta'").get()
  db.close()
  assert.deepEqual({ ...row }, { role: 'member', identity: 'beta' })

  // Thrown out of the game, it stays out until it connects again: then it is back
  await until('it is in the game', () => bridge.bots.get('Beta')?.online)
  bridge.kick('Beta')
  await sleep(300)
  assert.equal(bridge.requestsOf('bot.spawn').length, 1)
  bridge.dropConnections()
  await asked('bot.spawn', 2)
  await leave()
})
