// Worlds: what a bot knows about one world is kept in a folder of that world (store/world.ts). The id comes from the
// body; here it is given directly. "Restart" means opening the same directories again.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { describe, it } from 'vitest'
import { worldChangeNote } from '../src/agent/lines.ts'
import { probeWorld } from '../src/bridge/probe.ts'
import { ConfigStore } from '../src/store/config.ts'
import { MemoryStore } from '../src/store/memory.ts'
import { MethodStore } from '../src/store/methods.ts'
import { WorldSettingsStore } from '../src/store/world-settings.ts'
import { BOT_WORLD_ENTRIES, SHARED_WORLD_ENTRIES, adoptWorldData, adoptedWorld, openWorld, worldDir, worldFromEnv, worldOf } from '../src/store/world.ts'
import { chat, makeAgent, reply } from './agent-harness.ts'
import { tmpDir, waitFor } from './helpers.ts'

const A = { id: '0b0e6c8e-6a2b-4b53-9d5c-3f2a8b1c7d10', name: 'World' }
const B = { id: '7f3d2a10-1c4e-4f6a-8b9d-5e2c1a0b9f33', name: 'Skyblock' }

type T = { onTestFinished(fn: () => void): void }
function dirs(t: T): { dataDir: string; sharedDir: string; root: string } {
  const tmp = tmpDir()
  t.onTestFinished(tmp.cleanup)
  const dataDir = path.join(tmp.dir, 'bots', 'alu')
  const sharedDir = path.join(tmp.dir, 'shared')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(sharedDir, { recursive: true })
  return { dataDir, sharedDir, root: tmp.dir }
}
const write = (file: string, data: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data))
}
const read = (file: string): unknown => JSON.parse(fs.readFileSync(file, 'utf8'))
const location = (name: string) => ({ kind: 'location' as const, key: `location:${name}`, name, x: 1, y: 64, z: 2, dim: 0, what: 'a spot', by: 'self' as const, at: 1, why: '' })
const memory = (dir: string): MemoryStore => new MemoryStore(dir, () => 1000)

describe('worlds', () => {
  it('Only an id the body can have made is taken as a world: it becomes a folder name', () => {
    assert.deepEqual(worldOf(A.id, ' World '), A)
    assert.deepEqual(worldOf(A.id.toUpperCase()), { id: A.id })
    for (const bad of [undefined, '', 'world', '../../etc', `${A.id}/..`, 12]) assert.equal(worldOf(bad, 'x'), undefined)
    assert.deepEqual(worldFromEnv({ AIPLAYER_WORLD_ID: A.id, AIPLAYER_WORLD_NAME: 'World' }), A)
    assert.equal(worldFromEnv({}), undefined)
  })

  it('A body that reports no world: nothing is moved and every file stays where it always was', (t) => {
    const d = dirs(t)
    write(path.join(d.dataDir, 'memory.json'), { notes: { job: { text: 'smelt', updatedAt: 1 } } })
    const opened = openWorld({ ...d, world: undefined })
    assert.equal(opened.world, undefined)
    assert.equal(opened.botDir, d.dataDir)
    assert.equal(opened.sharedDir, d.sharedDir)
    assert.equal(fs.existsSync(path.join(d.dataDir, 'worlds')), false)
    assert.equal(fs.existsSync(path.join(d.dataDir, 'world.json')), false)
    assert.equal(memory(opened.botDir).get('job')?.text, 'smelt')
  })

  it('The first start that knows the world adopts everything the server already has into it, with a copy kept; what is of every world stays', (t) => {
    const d = dirs(t)
    for (const name of BOT_WORLD_ENTRIES.filter((n) => n !== 'helpers')) write(path.join(d.dataDir, name), { of: name })
    write(path.join(d.dataDir, 'helpers', 'h1.json'), { id: 'h1' })
    for (const name of ['config.json', 'identity.json', 'usage.json', 'bridge-state.json', 'squad-id']) write(path.join(d.dataDir, name), { of: name })
    write(path.join(d.dataDir, 'logs', 'activity.jsonl'), {})
    write(path.join(d.sharedDir, 'methods.json'), { version: 1, entries: [location('ore storage')] })
    write(path.join(d.sharedDir, 'manuals', 'ebf.md'), 'how')
    write(path.join(d.sharedDir, 'feedback.jsonl'), {})

    const logged: string[] = []
    const opened = openWorld({ ...d, world: A, now: 5, log: (m) => logged.push(m) })
    assert.deepEqual(opened.world, A)
    assert.equal(opened.botDir, worldDir(d.dataDir, A.id))
    assert.equal(opened.sharedDir, worldDir(d.sharedDir, A.id))
    assert.equal(opened.adoptedHere, true)
    for (const name of BOT_WORLD_ENTRIES) {
      assert.equal(fs.existsSync(path.join(d.dataDir, name)), false, name)
      assert.ok(fs.existsSync(path.join(opened.botDir, name)), name)
      assert.ok(fs.existsSync(path.join(d.dataDir, 'worlds', 'adoption-backup', name)), `backup of ${name}`)
    }
    assert.deepEqual(read(path.join(opened.botDir, 'helpers', 'h1.json')), { id: 'h1' })
    assert.deepEqual(read(path.join(d.dataDir, 'worlds', 'adoption-backup', 'helpers', 'h1.json')), { id: 'h1' })
    for (const name of ['config.json', 'identity.json', 'usage.json', 'bridge-state.json', 'squad-id', 'logs']) assert.ok(fs.existsSync(path.join(d.dataDir, name)), name)
    assert.ok(fs.existsSync(path.join(d.sharedDir, 'manuals', 'ebf.md')))
    assert.ok(fs.existsSync(path.join(d.sharedDir, 'feedback.jsonl')))
    assert.equal(new MethodStore(opened.sharedDir).list()[0]?.key, 'location:ore storage')
    assert.equal(adoptedWorld(d.dataDir), A.id)
    assert.equal(adoptedWorld(d.sharedDir), A.id)
    assert.equal(logged.length, 2)
    // It was the first world this bot knows of: there is nothing to tell it
    assert.equal(opened.record.untold(), undefined)

    // The next start: nothing more to move, and a file that turns up directly in the directory later is left alone
    write(path.join(d.dataDir, 'memory.json'), { notes: {} })
    const again = openWorld({ ...d, world: A, now: 6 })
    assert.equal(again.botDir, opened.botDir)
    assert.ok(fs.existsSync(path.join(d.dataDir, 'memory.json')))
    assert.deepEqual(read(path.join(again.botDir, 'memory.json')), { of: 'memory.json' })
  })

  it('A second world starts empty, going back restores the first as it was, and each change is told once', (t) => {
    const d = dirs(t)
    write(path.join(d.dataDir, 'memory.json'), { notes: { job: { text: 'smelt steel', updatedAt: 1 } } })
    write(path.join(d.dataDir, 'todo.json'), { marker: 'of A' })
    const first = openWorld({ ...d, world: A, now: 1 })
    new MethodStore(first.sharedDir).set(location('ore storage'))
    assert.equal(memory(first.botDir).get('job')?.text, 'smelt steel')

    const second = openWorld({ ...d, world: B, now: 2 })
    assert.notEqual(second.botDir, first.botDir)
    assert.equal(second.adoptedHere, false)
    assert.deepEqual(memory(second.botDir).list(), [])
    assert.equal(fs.existsSync(path.join(second.botDir, 'todo.json')), false)
    assert.deepEqual(new MethodStore(second.sharedDir).list(), [])
    assert.deepEqual(second.record.untold(), { world: B, from: A, beenHere: false, lines: ['talk', 'work'] })
    // Until it has been told, a restart in the same world still has it to tell
    assert.deepEqual(openWorld({ ...d, world: B, now: 3 }).record.untold(), { world: B, from: A, beenHere: false, lines: ['talk', 'work'] })
    // One line had its turn; the other is still to be told after a restart
    second.record.told('talk')
    assert.deepEqual(openWorld({ ...d, world: B, now: 4 }).record.untold()?.lines, ['work'])
    second.record.told('work')
    assert.equal(openWorld({ ...d, world: B, now: 4 }).record.untold(), undefined)
    memory(second.botDir).set('job', 'find an island')

    const back = openWorld({ ...d, world: A, now: 5 })
    assert.deepEqual(back.record.untold(), { world: A, from: B, beenHere: true, lines: ['talk', 'work'] })
    assert.equal(memory(back.botDir).get('job')?.text, 'smelt steel')
    assert.deepEqual(read(path.join(back.botDir, 'todo.json')), { marker: 'of A' })
    assert.equal(new MethodStore(back.sharedDir).list().length, 1)
    back.record.told()
    assert.equal(memory(openWorld({ ...d, world: B, now: 6 }).botDir).get('job')?.text, 'find an island')
  })

  it('A change the lines were never told about and then undone leaves nothing to tell; a renamed save is the same world', (t) => {
    const d = dirs(t)
    openWorld({ ...d, world: A, now: 1 })
    openWorld({ ...d, world: B, now: 2 })
    assert.equal(openWorld({ ...d, world: A, now: 3 }).record.untold(), undefined)
    const renamed = openWorld({ ...d, world: { id: A.id, name: 'Main' }, now: 4 })
    assert.equal(renamed.record.untold(), undefined)
    assert.equal(renamed.record.current()?.name, 'Main')
    assert.deepEqual(renamed.record.known().map((w) => w.id), [A.id, B.id])
  })

  it('When the game server cannot be asked, the world of the last session is opened; with none before, the directories as they are', (t) => {
    const d = dirs(t)
    assert.equal(openWorld({ ...d, world: undefined }).botDir, d.dataDir)
    const first = openWorld({ ...d, world: A, now: 1 })
    const offline = openWorld({ ...d, world: undefined, now: 2 })
    assert.deepEqual(offline.world, A)
    assert.equal(offline.botDir, first.botDir)
    assert.equal(offline.record.untold(), undefined)
  })

  it('An adoption cut short is finished into the world it began for, whatever world is loaded by then', (t) => {
    const d = dirs(t)
    write(path.join(d.dataDir, 'memory.json'), { notes: { a: { text: 'of A', updatedAt: 1 } } })
    write(path.join(d.dataDir, 'todo.json'), { of: 'A' })
    // The crash came after memory.json had been moved
    write(path.join(d.dataDir, 'worlds', 'adopting.json'), { id: A.id, at: 1 })
    fs.mkdirSync(worldDir(d.dataDir, A.id), { recursive: true })
    fs.renameSync(path.join(d.dataDir, 'memory.json'), path.join(worldDir(d.dataDir, A.id), 'memory.json'))

    const opened = openWorld({ ...d, world: B, now: 2 })
    assert.deepEqual(read(path.join(worldDir(d.dataDir, A.id), 'todo.json')), { of: 'A' })
    assert.equal(fs.existsSync(path.join(opened.botDir, 'todo.json')), false)
    assert.equal(adoptedWorld(d.dataDir), A.id)
    assert.equal(fs.existsSync(path.join(d.dataDir, 'worlds', 'adopting.json')), false)
    // Its last session was in the world the files belong to, so it is told that this is another
    assert.deepEqual(opened.record.untold(), { world: B, from: { id: A.id }, beenHere: false, lines: ['talk', 'work'] })
  })

  it('A file whose place in the world is already taken stays where it is, and a half-made backup copy is made again', (t) => {
    const d = dirs(t)
    write(path.join(d.dataDir, 'memory.json'), { old: true })
    write(path.join(worldDir(d.dataDir, A.id), 'memory.json'), { taken: true })
    write(path.join(d.dataDir, 'todo.json'), { whole: true })
    write(path.join(d.dataDir, 'worlds', 'adoption-backup', 'todo.json.partial'), { half: true })
    const logged: string[] = []
    const done = adoptWorldData(d.dataDir, A, BOT_WORLD_ENTRIES, { log: (m) => logged.push(m) })
    assert.deepEqual(done, { id: A.id, moved: ['todo.json'] })
    assert.deepEqual(read(path.join(d.dataDir, 'memory.json')), { old: true })
    assert.deepEqual(read(path.join(worldDir(d.dataDir, A.id), 'memory.json')), { taken: true })
    assert.deepEqual(read(path.join(d.dataDir, 'worlds', 'adoption-backup', 'todo.json')), { whole: true })
    assert.equal(fs.existsSync(path.join(d.dataDir, 'worlds', 'adoption-backup', 'todo.json.partial')), false)
    assert.match(logged[0]!, /memory\.json stays where it is/)
  })

  it("Seven brains starting at once adopt the squad's folder exactly once; a lock left by a dead brain does not hold them up", async (t) => {
    const d = dirs(t)
    const entries = Array.from({ length: 40 }, (_, i) => location(`spot ${i}`))
    write(path.join(d.sharedDir, 'methods.json'), { version: 1, entries })
    // Left behind by a process that no longer exists
    const lock = path.join(d.sharedDir, 'worlds', '.adopt.lock')
    write(lock, 2 ** 22 + 12345)
    fs.utimesSync(lock, new Date(Date.now() - 1000), new Date(Date.now() - 1000))
    const module = path.resolve(import.meta.dirname, '../src/store/world.ts')
    const script = `import { adoptWorldData } from ${JSON.stringify(module)}; const r = adoptWorldData(${JSON.stringify(d.sharedDir)}, { id: process.argv[1] }, ${JSON.stringify(SHARED_WORLD_ENTRIES)}); console.log(JSON.stringify(r))`
    // One of the seven even disagrees about the world: whoever gets there first decides, and all hear the same
    const results = await Promise.all(
      Array.from(
        { length: 7 },
        (_, i) =>
          new Promise<{ id: string; moved: string[] }>((resolve, reject) => {
            const child = spawn(process.execPath, ['--input-type=module', '-e', script, i === 3 ? B.id : A.id], { stdio: ['ignore', 'pipe', 'pipe'] })
            let out = ''
            let err = ''
            child.stdout.on('data', (c) => (out += String(c)))
            child.stderr.on('data', (c) => (err += String(c)))
            child.on('close', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err))))
          }),
      ),
    )
    const movers = results.filter((r) => r.moved.length > 0)
    assert.equal(movers.length, 1)
    const into = movers[0]!.id
    assert.ok(results.every((r) => r.id === into))
    assert.equal(new MethodStore(worldDir(d.sharedDir, into)).list().length, 40)
    assert.equal(fs.existsSync(path.join(d.sharedDir, 'methods.json')), false)
    assert.equal(fs.existsSync(lock), false)
    assert.equal((read(path.join(d.sharedDir, 'worlds', 'adoption-backup', 'methods.json')) as { entries: unknown[] }).entries.length, 40)
  }, 30_000)

  it('A bot without a squad keeps the base methods with its own files, and they go to the world with them', (t) => {
    const d = dirs(t)
    write(path.join(d.dataDir, 'methods.json'), { version: 1, entries: [location('home')] })
    const opened = openWorld({ dataDir: d.dataDir, sharedDir: d.dataDir, world: A })
    assert.equal(opened.sharedDir, opened.botDir)
    assert.equal(new MethodStore(opened.sharedDir).list().length, 1)
    assert.equal(opened.adoptedHere, true)
  })
})

describe("this world: the owner's name and rules for the loaded world", () => {
  const setEnvironment = (dataDir: string, name: string, rules: string): ConfigStore => {
    const config = new ConfigStore(dataDir)
    config.update((c) => void (c.bot.environment = { name, rules }))
    return config
  }

  it("Without a world they are the config's, as before", (t) => {
    const d = dirs(t)
    const config = setEnvironment(d.dataDir, 'Test server', 'Use materials freely.')
    const store = new WorldSettingsStore({ worldDir: undefined, config })
    assert.deepEqual(store.get(), { name: 'Test server', rules: 'Use materials freely.' })
    store.set({ rules: 'Ask first.' })
    assert.deepEqual(new ConfigStore(d.dataDir).get().bot.environment, { name: 'Test server', rules: 'Ask first.' })
  })

  it('What the owner had written goes to the world the old files went to; another world starts empty; going back finds them again', (t) => {
    const d = dirs(t)
    const config = setEnvironment(d.dataDir, 'Main server', 'Never touch the reactor.')
    const first = openWorld({ ...d, world: A })
    const inA = new WorldSettingsStore({ worldDir: first.sharedDir, config, adopt: first.adoptedHere })
    assert.deepEqual(inA.get(), { name: 'Main server', rules: 'Never touch the reactor.' })
    // A squad member reads what the leader's brain wrote, and sees a change without restarting
    const member = new WorldSettingsStore({ worldDir: first.sharedDir, config: new ConfigStore(path.join(d.root, 'bots', 'bo')), adopt: false })
    assert.deepEqual(member.get(), inA.get())
    inA.set({ name: 'Main', rules: 'Never touch the reactor.\nKeep 64 coal in the boiler chest.' })
    assert.equal(member.get().name, 'Main')
    assert.match(member.get().rules, /boiler chest/)

    const second = openWorld({ ...d, world: B })
    const inB = new WorldSettingsStore({ worldDir: second.sharedDir, config, adopt: second.adoptedHere })
    assert.deepEqual(inB.get(), { name: '', rules: '' })
    inB.set({ rules: 'Build above y=100 only.' })

    const back = openWorld({ ...d, world: A })
    assert.equal(new WorldSettingsStore({ worldDir: back.sharedDir, config, adopt: back.adoptedHere }).get().name, 'Main')
    assert.equal(new WorldSettingsStore({ worldDir: openWorld({ ...d, world: B }).sharedDir, config }).get().rules, 'Build above y=100 only.')
  })

  it('A member does not bring its own copy along, and what the owner emptied on purpose is not filled in again', (t) => {
    const d = dirs(t)
    const config = setEnvironment(d.dataDir, 'Copied', 'from the leader, long ago')
    const opened = openWorld({ ...d, world: A })
    assert.deepEqual(new WorldSettingsStore({ worldDir: opened.sharedDir, config, adopt: false }).get(), { name: '', rules: '' })
    const leader = new WorldSettingsStore({ worldDir: opened.sharedDir, config, adopt: true })
    assert.equal(leader.get().name, 'Copied')
    leader.set({ name: '', rules: '' })
    assert.deepEqual(new WorldSettingsStore({ worldDir: opened.sharedDir, config, adopt: true }).get(), { name: '', rules: '' })
  })
})

describe('asking the body which world is loaded', () => {
  const serve = async (t: T, answer: (line: string) => string | undefined): Promise<number> => {
    const server = net.createServer((socket) => {
      socket.on('data', (chunk) => {
        const out = answer(String(chunk))
        if (out !== undefined) socket.write(`${out}\n`)
      })
      socket.on('error', () => {})
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.onTestFinished(() => void server.close())
    return (server.address() as net.AddressInfo).port
  }
  const ask = (port: number) => probeWorld({ host: '127.0.0.1', port, token: 'secret', clientName: 'test', timeoutMs: 300 })

  it("The hello result of a body with world ids says which; an older body's says none; no answer is no answer", async (t) => {
    let asked = ''
    const withWorld = await serve(t, (line) => {
      asked = line
      return JSON.stringify({ id: 1, ok: true, result: { protocol: 2, serverEpoch: 'e', seq: 0, worldId: A.id, worldName: A.name } })
    })
    assert.deepEqual(await ask(withWorld), { worldId: A.id, worldName: A.name })
    // It sends no resume position, so nothing is replayed to it
    assert.deepEqual(JSON.parse(asked), { id: 1, method: 'hello', params: { token: 'secret', client: 'test' } })
    assert.deepEqual(await ask(await serve(t, () => JSON.stringify({ id: 1, ok: true, result: { protocol: 2, serverEpoch: 'e', seq: 0 } }))), {})
    assert.equal(await ask(await serve(t, () => JSON.stringify({ id: 1, ok: false, error: { code: 'unauthorized' } }))), undefined)
    assert.equal(await ask(await serve(t, () => undefined)), undefined)
  })
})

describe('telling the lines about another world', () => {
  it('Says which world this is and which the last one was, what starts empty or is back, and what still holds', () => {
    const fresh = worldChangeNote({ world: B, from: A, beenHere: false, lines: ['talk', 'work'] })
    assert.match(fresh, /"Skyblock"/)
    assert.match(fresh, /"World"/)
    assert.match(fresh, /start empty/)
    assert.match(fresh, /Manuals/)
    const back = worldChangeNote({ world: A, from: B, beenHere: true, lines: ['talk', 'work'] })
    assert.match(back, /as you left/)
    assert.notEqual(fresh, back)
    // A world the body gave no name for is called by the start of its id
    assert.match(worldChangeNote({ world: { id: B.id }, from: A, beenHere: false, lines: [] }), /"7f3d2a10"/)
  })

  it('Both lines read it once: at their next turn, and not again after a restart', async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const toldLines: string[] = []
    const h = makeAgent({ dir: tmp.dir, worldChange: { world: B, from: A, beenHere: false, lines: ['talk', 'work'] }, worldChangeTold: (line) => toldLines.push(line) })
    h.talk.enqueue(reply('Hello'))
    h.agent.handleEvent(chat('Steve', 'Alu hello'))
    await waitFor('the talk line answered', () => h.talk.requests.length >= 1)
    await h.agent.whenIdle()
    assert.match(h.talk.lastUserText(0), /different world/)
    assert.match(h.talk.lastUserText(0), /Skyblock/)
    h.agent.handleEvent({ type: 'notice', time: Date.now(), wake: true, text: 'Look around.' })
    await waitFor('the work line took its turn', () => h.llm.requests.length >= 1)
    await h.agent.whenIdle()
    assert.match(h.llm.lastUserText(0), /Skyblock/)
    assert.deepEqual(toldLines, ['talk', 'work'])
    // Neither is told a second time in the same session
    h.talk.enqueue(reply('Yes'))
    h.agent.handleEvent(chat('Steve', 'Alu still there'))
    await waitFor('the talk line answered once more', () => h.talk.requests.length >= 2)
    await h.agent.whenIdle()
    assert.equal(/different world/.test(h.talk.lastUserText(h.talk.requests.length - 1)), false)
    await h.agent.stop()

    const again = h.restart()
    t.onTestFinished(() => again.agent.stop())
    const before = again.talk.requests.length
    again.talk.enqueue(reply('Hello again'))
    again.agent.handleEvent(chat('Steve', 'Alu are you there'))
    await waitFor('the talk line answered again', () => again.talk.requests.length > before)
    await again.agent.whenIdle()
    assert.match(again.talk.lastUserText(before), /are you there/)
    assert.equal(/Skyblock/.test(again.talk.lastUserText(before)), false)
  })
})
