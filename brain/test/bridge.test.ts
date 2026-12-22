import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'vitest'
import { BridgeApi } from '../src/bridge/api.ts'
import { BridgeClient } from '../src/bridge/client.ts'
import type { ReadyInfo, ResumeState } from '../src/bridge/client.ts'
import { BridgeError } from '../src/bridge/protocol.ts'
import { readBridgeToken } from '../src/bridge/token.ts'
import { gridFromBlocks } from '../src/render/index.ts'
import type { BridgeEvent } from '../src/bridge/protocol.ts'
import { sleep, tmpDir, waitFor } from './helpers.ts'
import { MockBridge, NO_REPLY } from './mock-bridge.ts'

interface Harness {
  client: BridgeClient
  events: BridgeEvent[]
  readies: ReadyInfo[]
  saved: { state: ResumeState | undefined }
}

describe('the bridge client', () => {
  let bridge: MockBridge
  const clients: BridgeClient[] = []

  function connect(opts: { token?: string; saved?: { state: ResumeState | undefined }; requestTimeoutMs?: number } = {}): Harness {
    const saved = opts.saved ?? { state: undefined }
    const client = new BridgeClient({
      address: () => ({ host: '127.0.0.1', port: bridge.port }),
      token: () => opts.token ?? bridge.token,
      clientName: 'brain/test',
      requestTimeoutMs: opts.requestTimeoutMs ?? 2000,
      reconnectMinMs: 20,
      reconnectMaxMs: 100,
      resume: { load: () => saved.state, save: (s) => (saved.state = s) },
    })
    const events: BridgeEvent[] = []
    const readies: ReadyInfo[] = []
    client.onEvent((e) => events.push(e))
    client.onReady((r) => readies.push(r))
    client.start()
    clients.push(client)
    return { client, events, readies, saved }
  }

  const connected = (h: Harness) => waitFor('bridge connected', () => h.client.isConnected())

  beforeEach(async () => {
    bridge = new MockBridge({ bots: ['Alu'] })
    await bridge.start()
  })
  afterEach(async () => {
    for (const c of clients.splice(0)) c.stop()
    await bridge.stop()
  })

  it('The handshake carries the token and the client name, and after it requests get their results', async () => {
    const h = connect()
    await connected(h)
    assert.equal(bridge.hellos[0]!.token, bridge.token)
    assert.equal(bridge.hellos[0]!.client, 'brain/test')
    const status = await new BridgeApi(h.client).botStatus('Alu')
    assert.equal(status.name, 'Alu')
    assert.equal(status.online, true)
    assert.deepEqual(status.block, { x: 10, y: 64, z: -4 })
    assert.equal(h.client.status().state, 'connected')
    assert.equal(h.client.status().hello?.modVersion, 'v0.1.0-mock')
  })

  it('world.blocks: the blocks of a box come back in the order of the protocol (x fastest, then z, y last; number 0 is air; unloaded ones are "?"), and the brain can tell what every cell is', async () => {
    const h = connect()
    await connected(h)
    // Fake world: y=64 is grass, below it stone, above it air; (12,64,-4) is a chest, (14,64,-4) a drawer; chunks
    // with x over 1000 aren't loaded
    const raw = await new BridgeApi(h.client).worldBlocks({ x2: 14, y2: 65, z2: -4, x1: 12, y1: 63, z1: -5, dim: 0 })
    assert.deepEqual([raw.x, raw.y, raw.z, raw.sx, raw.sy, raw.sz, raw.unloaded], [12, 63, -5, 3, 3, 2, 0])
    assert.deepEqual(raw.palette[0], { id: 'minecraft:air', meta: 0 })
    assert.equal(raw.runs.filter((_, i) => i % 2 === 1).reduce((a, b) => a + b, 0), 3 * 3 * 2)
    const area = gridFromBlocks(raw)
    const at = (x: number, y: number, z: number): string => area.kinds[area.cells[((y - raw.y) * raw.sz + (z - raw.z)) * raw.sx + (x - raw.x)]!]!.id
    assert.deepEqual(
      [at(12, 64, -4), at(13, 64, -4), at(14, 64, -4), at(12, 64, -5), at(14, 63, -4), at(12, 65, -4)],
      ['minecraft:chest', 'minecraft:grass', 'StorageDrawers:fullDrawers2', 'minecraft:grass', 'minecraft:stone', 'minecraft:air'],
    )
    // Half of it is in chunks that aren't loaded
    const edge = gridFromBlocks(await new BridgeApi(h.client).worldBlocks({ x1: 999, y1: 64, z1: 0, x2: 1002, y2: 64, z2: 0 }))
    assert.deepEqual([edge.unloaded, edge.kinds.map((k) => k.id)], [2, ['minecraft:air', 'minecraft:grass', '?']])
    // At most 64 blocks per side
    await assert.rejects(new BridgeApi(h.client).worldBlocks({ x1: 0, y1: 0, z1: 0, x2: 64, y2: 0, z2: 0 }), (e) => e instanceof BridgeError && e.code === 'too_large')
  })

  it('When the other side returns an error, the request fails with a BridgeError that has the error code', async () => {
    const h = connect()
    await connected(h)
    await assert.rejects(new BridgeApi(h.client).botStatus('Nobody'), (e: unknown) => {
      assert.ok(e instanceof BridgeError)
      assert.equal(e.code, 'not_found')
      assert.match(e.message, /Nobody/)
      return true
    })
  })

  it('When the other side never answers, the request fails with timeout after a while and the connection stays usable', async () => {
    bridge.on('server.info', () => NO_REPLY)
    const h = connect({ requestTimeoutMs: 80 })
    await connected(h)
    await assert.rejects(h.client.request('server.info'), (e: unknown) => e instanceof BridgeError && e.code === 'timeout')
    const list = (await h.client.request('bot.list')) as { bots: unknown[] }
    assert.equal(list.bots.length, 1)
  })

  it('When not connected, a request fails at once with disconnected', async () => {
    await bridge.stop()
    const h = connect()
    await assert.rejects(h.client.request('server.info'), (e: unknown) => e instanceof BridgeError && e.code === 'disconnected')
  })

  it("With the wrong token it can't connect, and the state says that the token was refused", async () => {
    const h = connect({ token: 'wrong-token' })
    const status = await waitFor('unauthorized reported', () => {
      const s = h.client.status()
      return s.lastError && /unauthorized/.test(s.lastError) ? s : undefined
    })
    assert.notEqual(status.state, 'connected')
    assert.equal(bridge.connectedClients, 0)
  })

  it("With no token configured it doesn't connect or retry at all; it connects once configured and restarted", async () => {
    let token: string | undefined
    const client = new BridgeClient({
      address: () => ({ host: '127.0.0.1', port: bridge.port }),
      token: () => token,
      clientName: 'brain/test',
      reconnectMinMs: 10,
      reconnectMaxMs: 20,
    })
    clients.push(client)
    client.start()
    await sleep(80)
    assert.equal(client.status().state, 'unconfigured')
    assert.equal(client.status().lastError, undefined)
    assert.equal(bridge.hellos.length, 0)
    await assert.rejects(client.request('server.info'), (e: unknown) => e instanceof BridgeError && e.code === 'disconnected')

    token = bridge.token // Filled in on the panel
    client.restart()
    await waitFor('connected after configuring', () => client.isConnected())
    assert.equal(bridge.hellos.length, 1)
  })

  it("The token can't be read yet at the start (the game server hasn't written the token file): it says why and keeps trying, and connects by itself once the token is there", async () => {
    let tokenFileExists = false
    const client = new BridgeClient({
      address: () => ({ host: '127.0.0.1', port: bridge.port }),
      token: () => {
        if (!tokenFileExists) throw new Error('Cannot read the bridge token file /somewhere/bridge-token.txt (ENOENT)')
        return bridge.token
      },
      clientName: 'brain/test',
      reconnectMinMs: 20,
      reconnectMaxMs: 60,
    })
    clients.push(client)
    client.start()
    assert.equal(client.status().state, 'waiting')
    assert.match(client.status().lastError ?? '', /Cannot read the bridge token file/)
    assert.equal(bridge.connectedClients, 0)

    tokenFileExists = true
    await waitFor('connected once the token is readable', () => client.isConnected(), 3000)
    assert.equal(client.status().lastError, undefined)
  })

  it('The brain starts first and the game server later: it connects by itself once the server is up', async () => {
    await bridge.stop()
    const h = connect()
    await waitFor('a failed attempt is reported', () => h.client.status().lastError !== undefined)
    assert.equal(h.client.isConnected(), false)
    await bridge.start()
    await connected(h)
    assert.equal(bridge.connectedClients, 1)
  })

  it('When the connection breaks while waiting for a response, the request fails with disconnected', async () => {
    bridge.on('server.info', () => NO_REPLY)
    const h = connect()
    await connected(h)
    const pending = h.client.request('server.info')
    bridge.dropConnections()
    await assert.rejects(pending, (e: unknown) => e instanceof BridgeError && e.code === 'disconnected')
  })

  it('A large response over several TCP packets with multi-byte characters is received whole', async () => {
    const big = '方块'.repeat(300_000) // About 1.8 MB of UTF-8
    bridge.on('world.block', () => ({ id: 'minecraft:stone', name: big }))
    const h = connect()
    await connected(h)
    const block = await new BridgeApi(h.client).worldBlock({ x: 0, y: 0, z: 0 })
    assert.equal(block.name?.length, big.length)
    assert.equal(block.name, big)
  })

  it('A 2 MiB schematic file (the largest the protocol allows) reaches the body whole through blueprint.put', async () => {
    const file = Buffer.alloc(2 * 1024 * 1024)
    for (let i = 0; i < file.length; i++) file[i] = (i * 31 + (i >> 8)) & 0xff
    let received: Buffer | undefined
    bridge.on('blueprint.put', (p) => {
      received = Buffer.from(String(p.data), 'base64')
      return { name: p.name, size: { x: 1, y: 1, z: 1 }, blocks: 1 }
    })
    const h = connect()
    await connected(h)
    const saved = await new BridgeApi(h.client).blueprintPut('big', file.toString('base64'))
    assert.equal(saved.name, 'big')
    assert.ok(received && received.equals(file), 'the body got every byte of the file')
  })

  it('Events are handed to the listener in the order they happened', async () => {
    const h = connect()
    await connected(h)
    bridge.chat('Steve', 'one')
    bridge.chat('Steve', 'two')
    bridge.emit('player.join', { player: 'Alex', uuid: 'u' })
    await waitFor('3 events', () => h.events.length === 3)
    assert.deepEqual(
      h.events.map((e) => [e.event, e.seq, e.data.message ?? e.data.player]),
      [
        ['chat', 1, 'one'],
        ['chat', 2, 'two'],
        ['player.join', 3, 'Alex'],
      ],
    )
  })

  it('After the connection was lost it reconnects by itself and gets the events missed meanwhile, without repeating those already received', async () => {
    const h = connect()
    await connected(h)
    bridge.chat('Steve', 'before')
    await waitFor('first event', () => h.events.length === 1)

    await bridge.stop() // Disconnect and refuse connections for now
    await waitFor('client noticed', () => !h.client.isConnected())
    bridge.chat('Steve', 'missed 1')
    bridge.chat('Steve', 'missed 2')
    await bridge.start()

    await waitFor('caught up', () => h.events.length === 3)
    assert.deepEqual(
      h.events.map((e) => e.data.message),
      ['before', 'missed 1', 'missed 2'],
    )
    // The second handshake has the previous epoch and lastSeq
    const second = bridge.hellos[1]!
    assert.equal(second.serverEpoch, bridge.epoch)
    assert.equal(second.lastSeq, 1)
    assert.deepEqual(
      h.readies.map((r) => r.epochChanged),
      [true, false],
    )
    // New events after reconnecting arrive as usual
    bridge.chat('Steve', 'after')
    await waitFor('live again', () => h.events.length === 4)
  })

  it('After the brain process restarted (a new client instance) it goes on from the position saved on disk', async () => {
    const first = connect()
    await connected(first)
    bridge.chat('Steve', 'seen by first')
    await waitFor('first event', () => first.events.length === 1)
    first.client.stop()

    bridge.chat('Steve', 'while brain was down')
    const second = connect({ saved: first.saved })
    await waitFor('replayed', () => second.events.length === 1)
    assert.equal(second.events[0]!.data.message, 'while brain was down')
    assert.equal(first.saved.state?.lastSeq, 2)
  })

  it("An entirely new client doesn't get earlier events and listens from the handshake on; later reconnects only get what was really missed", async () => {
    bridge.chat('Steve', 'long before the brain existed 1')
    bridge.chat('Steve', 'long before the brain existed 2')
    const h = connect()
    await connected(h)
    assert.equal(bridge.hellos[0]!.serverEpoch, undefined)
    assert.deepEqual(h.saved.state, { serverEpoch: bridge.epoch, lastSeq: 2 })

    // Reconnecting before any event was received: old events from before the handshake must not be brought up
    await bridge.stop()
    await waitFor('client noticed', () => !h.client.isConnected())
    bridge.chat('Steve', 'missed while disconnected')
    await bridge.start()
    await waitFor('caught up', () => h.events.length === 1)
    await sleep(50)
    assert.deepEqual(
      h.events.map((e) => e.data.message),
      ['missed while disconnected'],
    )
    assert.equal(bridge.hellos[1]!.lastSeq, 2)
  })

  it('After the server restarted (the epoch changed): it gets the events since this start, tells the upper layer to fetch the state again, and receives new events as usual', async () => {
    const h = connect()
    await connected(h)
    bridge.chat('Steve', 'a')
    bridge.chat('Steve', 'b')
    await waitFor('two events', () => h.events.length === 2)
    const oldEpoch = bridge.epoch

    // After the restart the bot comes online by itself: the welcome message and bot.spawned both happen before the
    // brain reconnects
    bridge.restart()
    await waitFor('reconnected to new epoch', () => h.readies.length === 2 && h.client.isConnected())
    assert.notEqual(bridge.epoch, oldEpoch)
    assert.equal(h.readies[1]!.epochChanged, true)
    // The handshake still has the old epoch and the old position
    assert.equal(bridge.hellos[1]!.serverEpoch, oldEpoch)
    const spawned = await waitFor('replayed bot.spawned of the new epoch', () => h.events.find((e) => e.event === 'bot.spawned'))
    assert.deepEqual(spawned.data, { bot: 'Alu' })
    await waitFor('resume position caught up', () => h.saved.state?.lastSeq === bridge.seq)
    assert.equal(h.saved.state?.serverEpoch, bridge.epoch)

    // In the new epoch seq counts from 1 again and must not be blocked by the old lastSeq; a new event is received
    // only once
    bridge.chat('Steve', 'fresh')
    await waitFor('fresh event', () => h.events.some((e) => e.data.message === 'fresh'))
    await sleep(50)
    assert.equal(h.events.filter((e) => e.data.message === 'fresh').length, 1)
    assert.equal(h.events.filter((e) => e.event === 'bot.spawned').length, 1)
  })
})

describe('the bridge token', () => {
  it('Without configuration it returns undefined; a token written directly takes precedence over the file', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    fs.writeFileSync(path.join(tmp.dir, 'token.txt'), 'from-file-123\n')
    assert.equal(readBridgeToken({ token: '', tokenFile: '' }, tmp.dir), undefined)
    assert.equal(readBridgeToken({ token: '', tokenFile: 'token.txt' }, tmp.dir), 'from-file-123')
    assert.equal(readBridgeToken({ token: '', tokenFile: path.join(tmp.dir, 'token.txt') }, '/somewhere/else'), 'from-file-123')
    assert.equal(readBridgeToken({ token: 'inline-456', tokenFile: 'token.txt' }, tmp.dir), 'inline-456')
  })

  it("When the token file doesn't exist or is empty, it says why", (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    fs.writeFileSync(path.join(tmp.dir, 'empty.txt'), '  \n')
    assert.throws(() => readBridgeToken({ token: '', tokenFile: 'missing.txt' }, tmp.dir), /Cannot read the bridge token file .*missing\.txt \(ENOENT\)/)
    assert.throws(() => readBridgeToken({ token: '', tokenFile: 'empty.txt' }, tmp.dir), /is empty/)
  })

  it("When the path points to something that isn't a token file (several lines, with spaces), its content isn't sent as the token", (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    fs.writeFileSync(path.join(tmp.dir, 'passwd'), 'root:x:0:0:root:/root:/bin/bash\ndaemon:x:1:1::/usr/sbin:/usr/sbin/nologin\n')
    fs.writeFileSync(path.join(tmp.dir, 'note.txt'), 'this is a sentence with spaces')
    fs.writeFileSync(path.join(tmp.dir, 'huge.txt'), 'a'.repeat(300))
    for (const name of ['passwd', 'note.txt', 'huge.txt']) {
      assert.throws(() => readBridgeToken({ token: '', tokenFile: name }, tmp.dir), /does not look like a bridge token file/, name)
    }
  })
})

