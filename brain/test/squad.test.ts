// A squad of bots (docs/SQUAD.md): each bot is a whole brain of its own (the harness), and they meet only in the shared
// SQLite file, as separate processes would.

import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'vitest'
import { MATE_WAKES_PER_HOUR, Squad } from '../src/agent/squad.ts'
import { SQUAD_GONE_MS, SquadRefused, SquadStore } from '../src/store/squad.ts'
import { squadSection } from '../src/agent/prompt.ts'
import { BridgeError } from '../src/bridge/protocol.ts'
import type { BridgeErrorCode } from '../src/bridge/protocol.ts'
import { MethodStore } from '../src/store/methods.ts'
import { LINE_TOOLS } from '../src/tools/index.ts'
import { chat, lineCalls, makeAgent, reply, told } from './agent-harness.ts'
import type { AgentHarness, MakeAgentOptions } from './agent-harness.ts'
import { reachable, sleep, tmpDir, waitFor } from './helpers.ts'
import { MockBridge } from './mock-bridge.ts'
import { MOCK_SQUAD_MAX, MockSquad } from './mock-squad.ts'

type T = { onTestFinished(fn: () => void | Promise<void>): void }

function squadOf(t: T, opts: MakeAgentOptions = {}) {
  const shared = tmpDir()
  const make = (name: string, role: 'leader' | 'member'): { h: AgentHarness; store: SquadStore } => {
    const store = new SquadStore(shared.dir, { id: name, name, role })
    store.join(Date.now())
    const h = makeAgent({ timing: { todoNudgeMs: 600_000 }, ...opts, settings: { botName: name, ...opts.settings }, squad: store })
    t.onTestFinished(async () => {
      await h.agent.stop()
      store.close()
      h.cleanup()
    })
    return { h, store }
  }
  const alpha = make('Alpha', 'leader')
  const beta = make('Beta', 'member')
  // One game for both: what one whispers with bot.tell, the other's body hears. offline: bots that are not in the game
  const bots: Record<string, AgentHarness> = { alpha: alpha.h, beta: beta.h }
  const offline = new Set<string>()
  for (const h of [alpha.h, beta.h]) {
    h.game.handlers['bot.tell'] = (p) => {
      const to = String(p.to).toLowerCase()
      if (offline.has(to)) throw new BridgeError('offline', `${String(p.to)} is not in the game`)
      bots[to]?.agent.handleEvent({ type: 'whisper', time: Date.now(), from: String(p.bot), message: String(p.message), isBot: true })
      return { output: [`You whisper to ${String(p.to)}: ${String(p.message)}`] }
    }
  }
  t.onTestFinished(() => shared.cleanup())
  return { shared: shared.dir, make, alpha, beta, offline }
}

/** A game server that runs the squad itself, as the leader's body: Beta and Gamma are members it keeps, neither running. */
function managedSquad(t: T) {
  const squad = squadOf(t)
  const events: { event: string; data: Record<string, unknown> }[] = []
  const kept = new MockSquad({ fail: (code, message) => new BridgeError(code as BridgeErrorCode, message), emit: (event, data) => void events.push({ event, data }) })
  Object.assign(squad.alpha.h.game.handlers, kept.handlers())
  kept.add('Beta', { job: 'Smelts what the others mine.', lastStartedAt: Date.now() - 3 * 3_600_000 })
  kept.add('Gamma')
  const summon = (input: Record<string, unknown>) => lineCalls(squad.alpha.h, 'talk', 'summon', { say: '', ...input }, 'Alpha, see to the squad')
  const starts = () => squad.alpha.h.game.callsOf('squad.start')
  return { ...squad, kept, events, summon, starts }
}

/** The opening of the first request that has the text in it. */
function requestWith(llm: AgentHarness['llm'], text: string): string | undefined {
  return llm.requests.map((_, i) => llm.lastUserText(i)).find((opening) => opening.includes(text))
}

describe('a squad: whispers', () => {
  it("what the leader whispers reaches the member's talk line word for word, and the answer comes back the same way", async (t) => {
    const { alpha, beta } = squadOf(t)
    beta.h.talk.enqueue(reply('', [{ id: 'a', name: 'whisper', input: { player: 'alpha', message: 'Done: 64 plates are in the chest at 10,64,10' } }]), reply(''))
    const sent = await lineCalls(alpha.h, 'talk', 'whisper', { player: 'beta', message: 'Make 64 iron plates.\nPut them in the chest at 10,64,10.' }, 'Alpha, plates please')
    assert.deepEqual(sent, { content: 'Whispered to Beta.', isError: false })
    await waitFor('the answer reached the leader', () => requestWith(alpha.h.talk, 'Done: 64 plates') !== undefined)
    assert.match(requestWith(beta.h.talk, 'Make 64 iron plates')!, /Alpha, a bot of your squad, whispers to you: Make 64 iron plates\.\nPut them in the chest at 10,64,10\./)
    assert.match(requestWith(alpha.h.talk, 'Done: 64 plates')!, /Beta, a bot of your squad, whispers to you: Done: 64 plates are in the chest at 10,64,10/)
    // In one piece through the game, not as a player's chat lines
    assert.deepEqual(alpha.h.game.callsOf('bot.tell').map((c) => [c.bot, c.to]), [['Alpha', 'Beta']])
    assert.deepEqual(alpha.h.game.callsOf('bot.command'), [])
    await Promise.all([alpha.h.agent.whenIdle(), beta.h.agent.whenIdle()])
  })

  it('a whisper finds no one outside the game, goes to a player as ever, and is not the work line\'s', async (t) => {
    const { alpha, offline } = squadOf(t)
    offline.add('beta')
    const gone = await lineCalls(alpha.h, 'talk', 'whisper', { player: 'Beta', message: 'Come to the base' }, 'Alpha, call Beta over')
    assert.deepEqual(gone, { content: 'Beta did not get it: it is not in the game. A whisper does not wait for it.', isError: true })
    await lineCalls(alpha.h, 'talk', 'whisper', { player: 'Steve', message: 'hello' }, 'Alpha, say hello')
    assert.deepEqual(alpha.h.game.callsOf('bot.command').map((c) => c.command), ['tell Steve hello'])
    const work = await lineCalls(alpha.h, 'work', 'whisper', { player: 'Beta', message: 'hello' })
    assert.match(work.content, /^Not done: "whisper" is not yours\./)
  })

  it('a body from before long whispers sends a short one as to a player, and refuses a long one', async (t) => {
    const { alpha } = squadOf(t)
    delete alpha.h.game.handlers['bot.tell']
    const short = await lineCalls(alpha.h, 'talk', 'whisper', { player: 'Beta', message: 'hello' }, 'Alpha, greet Beta')
    assert.equal(short.isError, false)
    assert.deepEqual(alpha.h.game.callsOf('bot.command').map((c) => c.command), ['tell Beta hello'])
    const long = await lineCalls(alpha.h, 'talk', 'whisper', { player: 'Beta', message: 'x'.repeat(300) }, 'Alpha, more')
    assert.match(long.content, /^Not sent: the body on the game server is older than long whispers between bots/)
  })

  it("a squad-mate's whisper wakes the talk line; a strange bot's does not, and neither does the mate's twenty-first in an hour", async (t) => {
    const { beta } = squadOf(t)
    const whispers = (from: string, message: string) => beta.h.agent.handleEvent({ type: 'whisper', time: Date.now(), from, message, isBot: true })
    whispers('Stranger', 'psst')
    await beta.h.agent.whenIdle()
    assert.equal(beta.h.talk.requests.length, 0)
    for (let i = 1; i <= MATE_WAKES_PER_HOUR; i++) {
      whispers('Alpha', `note ${i}`)
      await waitFor(`whisper ${i} woke it`, () => requestWith(beta.h.talk, `note ${i}`) !== undefined)
      await beta.h.agent.whenIdle()
    }
    const before = beta.h.talk.requests.length
    whispers('Alpha', 'one too many')
    await sleep(80)
    await beta.h.agent.whenIdle()
    assert.equal(beta.h.talk.requests.length, before)
    // It is still there, as background, the next time something wakes it
    beta.h.agent.handleEvent(chat('Steve', 'Beta hi'))
    await waitFor('it read the last one too', () => requestWith(beta.h.talk, 'one too many') !== undefined)
    await beta.h.agent.whenIdle()
  })
})

describe('a squad the game server runs: summon and roster', () => {
  it('summon starts a member that exists by its name, sends it out again, and says its line only when something was done', async (t) => {
    const { alpha, kept, events, summon, starts } = managedSquad(t)
    const called = await summon({ name: 'gamma', say: 'Gamma, to me.' })
    assert.match(called.content, /^Gamma is starting: the game server starts its brain, and its body comes into the game by itself\. .* Said in public chat\.$/)
    assert.deepEqual(starts(), [{ id: 'gamma' }])
    assert.equal(kept.identities.find((m) => m.id === 'gamma')!.state, 'running')
    assert.deepEqual(events.map((e) => [e.event, e.data.name, e.data.state]), [['squad.changed', 'Gamma', 'starting'], ['squad.changed', 'Gamma', 'running']])

    const again = await summon({ name: 'Gamma' })
    assert.deepEqual(again, { content: 'Gamma is already running, in the game.', isError: false })
    assert.equal(starts().length, 1)

    const sent = await summon({ name: 'Gamma', leave: true })
    assert.deepEqual(sent, { content: 'Gamma is sent out: its body leaves the game and its brain ends. Its memory, todo list and settings are kept for the next start.', isError: false })
    assert.deepEqual(alpha.h.game.callsOf('squad.stop'), [{ id: 'gamma' }])
    assert.equal(kept.identities.find((m) => m.id === 'gamma')!.state, 'stopped')
    const twice = await summon({ name: 'Gamma', leave: true })
    assert.match(twice.content, /^Gamma is not running \(stopped, last started a moment ago\), so there was nothing to send out\.$/)
    assert.equal(alpha.h.game.callsOf('squad.stop').length, 1)

    const stranger = await summon({ name: 'Delta', say: 'Delta, come.' })
    assert.deepEqual(stranger, { content: 'Not done: there is no member named "Delta" (members: Beta (stopped), Gamma (stopped)). new: true makes one.', isError: true })
    assert.deepEqual(alpha.h.game.said, ['Gamma, to me.'])
  })

  it('summon makes a new member with its job, speaking style and skin, and gives a member that exists new ones from its next start', async (t) => {
    const { kept, summon, starts } = managedSquad(t)
    const made = await summon({ name: 'Delta', new: true, job: 'Mines ores in the Overworld.', style: 'Gruff, few words.', skin: 'Notch' })
    assert.match(made.content, /^Delta is created \(with job, style, skin\) and starting: /)
    assert.deepEqual(starts(), [{ create: { name: 'Delta', job: 'Mines ores in the Overworld.', style: 'Gruff, few words.', skin: 'Notch' } }])
    assert.deepEqual(kept.identities.map((m) => [m.id, m.state]), [['beta', 'stopped'], ['gamma', 'stopped'], ['delta', 'running']])

    const taken = await summon({ name: 'delta', new: true })
    assert.deepEqual(taken, { content: 'Not done: a member named Delta exists already (running, in the game). Without new: true, summon starts that one.', isError: true })
    const late = await summon({ name: 'Delta', job: 'Smelting' })
    assert.match(late.content, /^Delta is already running, in the game\. Nothing was changed: job take effect when a member starts/)

    const changed = await summon({ name: 'Beta', job: 'Mines with Delta.' })
    assert.match(changed.content, /^Beta is starting, with a new job: /)
    assert.deepEqual(starts().at(-1), { id: 'beta', set: { job: 'Mines with Delta.' } })
    assert.deepEqual(kept.pending.get('beta'), { job: 'Mines with Delta.' })
    assert.equal(starts().length, 2)
  })

  it('what cannot be is said with its reason, and nothing is started: the cap, a name that is taken or no name, a field too long, a server still preparing', async (t) => {
    const { alpha, kept, summon, starts } = managedSquad(t)
    for (const [input, said] of [
      [{ name: 'has space', new: true }, /^Not done: "has space" cannot be a player's name/],
      [{ name: 'Alpha', new: true }, /^Not done: Alpha is your own name\.$/],
      [{ name: 'Delta', new: true, job: 'x'.repeat(601) }, /^Not done: job has 601 characters, and holds at most 600\.$/],
      [{ name: 'Delta', new: true, style: 'x'.repeat(2001) }, /^Not done: style has 2001 characters, and holds at most 2000\.$/],
      [{ name: 'Delta', new: true, skin: 'not a name' }, /^Not done: skin is the name of a Minecraft account/],
    ] as const) {
      const refused = await summon({ ...input, say: 'Welcome!' })
      assert.equal(refused.isError, true)
      assert.match(refused.content, said)
    }
    // A person has played under that name: the game server says so
    kept.humans.add('steve')
    const person = await summon({ name: 'Steve', new: true })
    assert.deepEqual(person, { content: 'Not done: the game server refused it: Steve is the name of a player who has played here.', isError: true })
    kept.preparing = true
    const early = await summon({ name: 'Gamma' })
    assert.match(early.content, /^Not done: the game server is still preparing what a member's brain runs on \(the runtime for brains is still being prepared\)\./)
    kept.preparing = false
    assert.deepEqual(starts().map((p) => (p.create as { name: string } | undefined)?.name ?? p.id), ['Steve', 'gamma'])

    // Six run: the seventh is not asked for, whether it exists or would be new
    for (const name of ['Beta', 'Gamma', 'M3', 'M4', 'M5', 'M6']) {
      if (!kept.identities.some((m) => m.name === name)) kept.add(name)
      kept.set(name.toLowerCase(), 'running')
    }
    kept.add('Eta')
    const asked = starts().length
    for (const input of [{ name: 'Eta' }, { name: 'Theta', new: true }]) {
      const full = await summon(input)
      assert.deepEqual(full, { content: 'Not done: 6 of at most 6 members are running, the most the game server runs at once. One has to be sent out before another can start.', isError: true })
    }
    assert.equal(starts().length, asked)
    // Another start got there first: the game server's own refusal is passed on
    kept.set('m6', 'stopped')
    alpha.h.game.handlers['squad.list'] = () => ({ max: MOCK_SQUAD_MAX, running: 5, identities: kept.identities })
    kept.set('m6', 'running')
    const raced = await summon({ name: 'Eta' })
    assert.deepEqual(raced, { content: 'Not done: the game server refused it: the squad already runs 6 members, the most allowed (6).', isError: true })
    assert.deepEqual(alpha.h.game.said, [])
  })

  it('roster lists every member the game server keeps, running or not, and how many run of the most allowed', async (t) => {
    const { alpha, kept, summon } = managedSquad(t)
    await summon({ name: 'Gamma' })
    kept.add('Delta', { state: 'failed', error: 'ended 5 times within a minute of starting', job: 'Mines ores.', skin: 'Notch' })
    kept.add('Eta', { state: 'running', botOnline: false })
    const listed = await lineCalls(alpha.h, 'talk', 'roster', {}, 'Alpha, who is there')
    assert.deepEqual(listed, {
      content: [
        '2 of at most 6 members are running.',
        '- Beta: stopped, last started 3 hours ago. Job: Smelts what the others mine.',
        '- Gamma: running, in the game.',
        '- Delta: failed (ended 5 times within a minute of starting): its brain kept ending and the game server gave up; a start tries again. Job: Mines ores. Skin: Notch',
        '- Eta: running, its body is not in the game.',
      ].join('\n'),
      isError: false,
    })
    kept.identities.length = 0
    assert.equal((await lineCalls(alpha.h, 'talk', 'roster', {}, 'Alpha, and now')).content, 'No member is stored yet; 0 of at most 6 members are running.')
  })

  it('a body from before managed squads: summon and roster say so, and nothing is said in chat', async (t) => {
    const { alpha } = squadOf(t)
    const old = 'Not done: the body on the game server predates managed squads, so it cannot start a member, send one out or list them. That takes a newer version of the mod on the game server.'
    for (const input of [{ name: 'Beta' }, { name: 'Beta', leave: true }, { name: 'Delta', new: true }]) {
      assert.deepEqual(await lineCalls(alpha.h, 'talk', 'summon', { say: 'Come!', ...input }, 'Alpha, bring them'), { content: old, isError: true })
    }
    assert.deepEqual(await lineCalls(alpha.h, 'talk', 'roster', {}, 'Alpha, who is there'), { content: old, isError: true })
    assert.deepEqual(alpha.h.game.said, [])
  })

  it("the mock body's squad as the protocol has it: only the leader asks, at most six run, and each change is an event", () => {
    const bridge = new MockBridge()
    const events: Record<string, unknown>[] = []
    const emit = bridge.emit.bind(bridge)
    bridge.emit = (event, data) => {
      if (event === 'squad.changed') events.push(data)
      return emit(event, data)
    }
    const call = (method: 'squad.list' | 'squad.start' | 'squad.stop', params: Record<string, unknown> = {}, role?: string) => {
      try {
        return bridge.squad.handle(method, params, role)
      } catch (e) {
        return (e as { code: string }).code
      }
    }
    assert.equal(call('squad.list', {}, 'member'), 'denied')
    assert.equal(call('squad.start', { id: 'nobody' }), 'not_found')
    assert.equal(call('squad.start', { create: { name: 'two words' } }), 'bad_request')
    assert.equal(call('squad.start', { create: { name: 'A1', job: 'x'.repeat(601) } }), 'bad_request')
    for (let n = 1; n <= MOCK_SQUAD_MAX; n++) assert.deepEqual(call('squad.start', { create: { name: `A${n}` } }, 'leader'), { id: `a${n}`, name: `A${n}`, state: 'starting' })
    assert.equal(call('squad.start', { create: { name: 'A7' } }), 'denied')
    assert.equal(call('squad.start', { create: { name: 'a1' } }), 'denied')
    assert.deepEqual(call('squad.start', { id: 'a1' }), { id: 'a1', name: 'A1', state: 'running' })
    assert.deepEqual(call('squad.stop', { id: 'a1' }), { id: 'a1', state: 'stopping' })
    assert.deepEqual(call('squad.stop', { id: 'a1' }), { id: 'a1', state: 'stopped' })
    const list = call('squad.list') as { max: number; running: number; identities: { id: string; state: string; createdAt: number }[] }
    assert.deepEqual([list.max, list.running, list.identities.length], [6, 5, 6])
    assert.equal(typeof list.identities[0]!.createdAt, 'number')
    assert.deepEqual(events.slice(-2), [{ id: 'a1', name: 'A1', state: 'stopping' }, { id: 'a1', name: 'A1', state: 'stopped', reason: 'stopped by the leader' }])
  })
})

describe('a squad: what each sees', () => {
  it('each sees the others and what they are doing in its state, and hears what they say in public chat', async (t) => {
    const { alpha, beta } = squadOf(t)
    beta.store.beat('Beta', { state: 'task', detail: 'dig' }, Date.now())
    alpha.h.agent.handleEvent(told('look'))
    await alpha.h.agent.whenIdle()
    assert.match(alpha.h.llm.lastUserText(0), /Your squad:\n- Beta: its body is on a task \(dig\)/)
    assert.match(alpha.h.llm.requests[0]!.system ?? '', /^# Your squad$/m)
    beta.h.agent.handleEvent({ type: 'chat', time: Date.now(), player: 'Alpha', message: 'I have the lathe at 9,64,9 until dusk', isBot: true })
    await beta.h.agent.whenIdle()
    assert.equal(beta.h.talk.requests.length, 0)
    beta.h.agent.handleEvent(chat('Steve', 'Beta hi'))
    await beta.h.agent.whenIdle()
    const seen = beta.h.talk.lastUserText(0)
    assert.match(seen, /Your squad:\n- Alpha, the leader: /)
    assert.ok(seen.includes('I have the lathe at 9,64,9 until dusk'))
  })

  it("a member reads its job in its squad section on both lines; the leader reads whose decision it is who runs", async (t) => {
    const { alpha, beta } = squadOf(t, { settings: { job: 'Mines ores; brings them to the smeltery chest.' } })
    for (const [h, line] of [[alpha.h, 'talk'], [beta.h, 'talk'], [beta.h, 'work']] as const) {
      h.agent.handleEvent(line === 'talk' ? chat('Steve', `${h.settings.botName} hi`) : told('hi'))
      await h.agent.whenIdle()
    }
    const mine = /^Your job in the squad: Mines ores; brings them to the smeltery chest\.$/m
    assert.match(beta.h.talk.requests[0]!.system ?? '', mine)
    assert.match(beta.h.llm.requests[0]!.system ?? '', mine)
    const leader = alpha.h.talk.requests[0]!.system ?? ''
    assert.equal(mine.test(leader), false)
    assert.ok(leader.includes("A member that is not running cannot hear you. summon starts one, creates one or sends one out, and which members run is your owner's decision."))
    assert.equal(squadSection('member', 'talk').includes('Your job'), false)
    assert.equal(squadSection('member', 'talk', '  ').includes('Your job'), false)
  })

  it('the talk line whispers to squad-mates and the leader summons; a bot in no squad has neither and its prompt says nothing of it', async (t) => {
    const { alpha, beta } = squadOf(t)
    const tools = async (h: AgentHarness, line: 'talk' | 'work') => {
      h.agent.handleEvent(line === 'talk' ? chat('Steve', `${h.settings.botName} hi`) : told('hi'))
      await h.agent.whenIdle()
      return (line === 'talk' ? h.talk : h.llm).requests[0]!.tools!
    }
    const extra = async (h: AgentHarness, line: 'talk' | 'work'): Promise<string[]> => {
      const own = new Set(LINE_TOOLS[line].map((x) => x.name))
      return reachable(await tools(h, line)).filter((n) => !own.has(n))
    }
    const whisper = (list: Awaited<ReturnType<typeof tools>>) => list.filter((x) => x.name === 'whisper').map((x) => x.description.includes('bot of your squad'))
    assert.deepEqual(whisper(await tools(alpha.h, 'talk')), [true])
    assert.deepEqual(await extra(alpha.h, 'talk'), ['summon', 'roster'])
    assert.deepEqual(await extra(alpha.h, 'work'), [])
    assert.deepEqual(whisper(await tools(beta.h, 'talk')), [true])
    assert.deepEqual(await extra(beta.h, 'talk'), [])
    assert.deepEqual(await extra(beta.h, 'work'), [])
    const solo = makeAgent()
    t.onTestFinished(async () => {
      await solo.agent.stop()
      solo.cleanup()
    })
    assert.deepEqual(whisper(await tools(solo, 'talk')), [false])
    assert.deepEqual(await extra(solo, 'work'), [])
    // No section on a squad; that base methods and manuals are a squad's to share is said to every bot
    assert.equal((solo.llm.requests[0]!.system ?? '').includes('# Your squad'), false)
  })
})

describe('the shared file', () => {
  function stores(t: T) {
    const tmp = tmpDir()
    const alpha = new SquadStore(tmp.dir, { id: 'Alpha', name: 'Alpha', role: 'leader' })
    const beta = new SquadStore(tmp.dir, { id: 'Beta', name: 'Beta', role: 'member' })
    const gamma = new SquadStore(tmp.dir, { id: 'Gamma', name: 'Gamma', role: 'member' })
    for (const s of [alpha, beta, gamma]) s.join(1000)
    t.onTestFinished(() => {
      for (const s of [alpha, beta, gamma]) s.close()
      tmp.cleanup()
    })
    return { dir: tmp.dir, alpha, beta, gamma }
  }

  it('refuses a second leader while the first one runs', (t) => {
    const { dir } = stores(t)
    const second = new SquadStore(dir, { id: 'Zeta', name: 'Zeta', role: 'leader' })
    t.onTestFinished(() => second.close())
    assert.throws(() => second.join(2000), SquadRefused)
    second.join(1000 + SQUAD_GONE_MS)
  })

  it("a member says which of the game server's identities it is; a file from when members were called in and out still opens", (t) => {
    const tmp = tmpDir()
    t.onTestFinished(() => tmp.cleanup())
    const old = new DatabaseSync(path.join(tmp.dir, 'squad.db'))
    old.exec('CREATE TABLE member (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, role TEXT NOT NULL, seen_at INTEGER NOT NULL, doing TEXT NOT NULL, call INTEGER)')
    old.prepare("INSERT INTO member VALUES ('uuid-beta', 'Beta', 'member', 5, '{\"state\":\"offline\"}', 1)").run()
    old.close()
    const beta = new SquadStore(tmp.dir, { id: 'uuid-beta', name: 'Beta', role: 'member', identity: 'beta' })
    const alpha = new SquadStore(tmp.dir, { id: 'uuid-alpha', name: 'Alpha', role: 'leader' })
    t.onTestFinished(() => {
      beta.close()
      alpha.close()
    })
    beta.join(1000)
    alpha.join(1000)
    assert.deepEqual(alpha.members().map((m) => [m.name, m.identity]), [['Alpha', undefined], ['Beta', 'beta']])
    // What a leader of that time last asked of it is nobody's business now: it is in the game because its brain runs
    assert.equal(beta.memberDoor('uuid-beta', 1000)?.name, 'Beta')
  })

  it("a squad-mate's whispers stop waking after many in an hour, and wake again when the hour has passed", (t) => {
    const { beta } = stores(t)
    let now = 1000
    const squad = new Squad({ store: beta, botName: () => 'Beta', doing: () => ({ state: 'idle' }), log: () => {}, now: () => now })
    assert.deepEqual([squad.mate('alpha'), squad.mate('Beta'), squad.mate('Steve')], ['Alpha', undefined, undefined])
    for (let i = 1; i <= MATE_WAKES_PER_HOUR; i++) assert.equal(squad.wakes('Alpha'), true, `whisper ${i}`)
    assert.equal(squad.wakes('alpha'), false)
    assert.equal(squad.wakes('Gamma'), true)
    now += 3_600_000
    assert.equal(squad.wakes('Alpha'), true)
  })

  it('a renamed bot is still the same bot; a name in use is refused', (t) => {
    const { dir, alpha, beta } = stores(t)
    beta.beat('Epsilon', { state: 'idle' }, 2000)
    assert.deepEqual(alpha.members().map((m) => m.name), ['Alpha', 'Epsilon', 'Gamma'])
    beta.leave()
    const back = new SquadStore(dir, { id: 'Beta', name: 'Zeta', role: 'member' })
    t.onTestFinished(() => back.close())
    back.join(3000)
    assert.deepEqual(alpha.members().map((m) => m.name), ['Alpha', 'Gamma', 'Zeta'])
    assert.throws(() => back.beat('gamma', { state: 'idle' }, 4000), /already called gamma/)
  })

  it('a base method recorded by one brain is there for another, and neither overwrites the other', (t) => {
    const { dir } = stores(t)
    const a = new MethodStore(path.join(dir))
    const b = new MethodStore(path.join(dir))
    a.set({ kind: 'part', key: 'part:plate', by: 'owner', at: 1, why: '', prefix: 'plate', way: 'Bender' })
    b.set({ kind: 'part', key: 'part:stick', by: 'self', at: 2, why: '', prefix: 'stick', way: 'Lathe' })
    assert.deepEqual(a.list().map((m) => m.key), ['part:plate', 'part:stick'])
    assert.equal(b.get('part:plate')?.key, 'part:plate')
  })
})
