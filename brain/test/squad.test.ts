// A squad of bots (docs/SQUAD.md): each bot is a whole brain of its own (the harness), and they meet only in the shared
// SQLite file, as separate processes would.

import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'vitest'
import { MATE_WAKES_PER_HOUR, Squad } from '../src/agent/squad.ts'
import { SQUAD_GONE_MS, SquadRefused, SquadStore } from '../src/store/squad.ts'
import { BridgeError } from '../src/bridge/protocol.ts'
import { MethodStore } from '../src/store/methods.ts'
import { LINE_TOOLS } from '../src/tools/index.ts'
import { chat, lineCalls, makeAgent, reply, told } from './agent-harness.ts'
import type { AgentHarness, MakeAgentOptions } from './agent-harness.ts'
import { sleep, tmpDir, waitFor } from './helpers.ts'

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

describe('a squad: coming into the game', () => {
  it('a summoned member comes in, and leaves when sent out; the line is said in public chat', async (t) => {
    const calls: boolean[] = []
    const { alpha, beta } = squadOf(t, { squadBody: { set: async (online) => void calls.push(online) } })
    const called = await lineCalls(alpha.h, 'talk', 'summon', { name: 'beta', say: 'Beta, to me.' }, 'Alpha, bring Beta in')
    assert.match(called.content, /^Beta is called and should be in the game within a few seconds.* Said in public chat\.$/)
    await waitFor('it came in', () => calls.length === 1)
    await lineCalls(alpha.h, 'talk', 'summon', { name: 'Beta', leave: true, say: '' }, 'Alpha, send Beta home')
    await waitFor('it left', () => calls.length === 2)
    assert.deepEqual(calls, [true, false])
    assert.equal(beta.store.called(), undefined)
    assert.deepEqual(alpha.h.game.said, ['Beta, to me.'])
    const stranger = await lineCalls(alpha.h, 'talk', 'summon', { name: 'Delta', say: 'Delta, come.' }, 'Alpha, bring Delta in')
    assert.equal(stranger.isError, true)
    assert.deepEqual(alpha.h.game.said, ['Beta, to me.'])
  })

  it('a member whose brain is down cannot be summoned', (t) => {
    const { alpha, beta } = squadOf(t)
    beta.store.leave()
    assert.throws(() => alpha.store.summon('Beta', true, Date.now() + SQUAD_GONE_MS * 2), /only your owner can start it/)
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

  it('the talk line whispers to squad-mates and the leader summons; a bot in no squad has neither and its prompt says nothing of it', async (t) => {
    const { alpha, beta } = squadOf(t)
    const tools = async (h: AgentHarness, line: 'talk' | 'work') => {
      h.agent.handleEvent(line === 'talk' ? chat('Steve', `${h.settings.botName} hi`) : told('hi'))
      await h.agent.whenIdle()
      return (line === 'talk' ? h.talk : h.llm).requests[0]!.tools!
    }
    const extra = async (h: AgentHarness, line: 'talk' | 'work'): Promise<string[]> => {
      const own = new Set(LINE_TOOLS[line].map((x) => x.name))
      return (await tools(h, line)).map((x) => x.name).filter((n) => !own.has(n))
    }
    const whisper = (list: Awaited<ReturnType<typeof tools>>) => list.filter((x) => x.name === 'whisper').map((x) => x.description.includes('bot of your squad'))
    assert.deepEqual(whisper(await tools(alpha.h, 'talk')), [true])
    assert.deepEqual(await extra(alpha.h, 'talk'), ['summon'])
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
    assert.equal((solo.llm.requests[0]!.system ?? '').includes('squad'), false)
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

  it('refuses a second leader while the first one runs, and to summon a stranger', (t) => {
    const { dir, alpha } = stores(t)
    const second = new SquadStore(dir, { id: 'Zeta', name: 'Zeta', role: 'leader' })
    t.onTestFinished(() => second.close())
    assert.throws(() => second.join(2000), SquadRefused)
    assert.throws(() => alpha.summon('Delta', true, 2000), /members: Beta, Gamma/)
    second.join(1000 + SQUAD_GONE_MS)
  })

  it("a squad-mate's whispers stop waking after many in an hour, and wake again when the hour has passed", (t) => {
    const { beta } = stores(t)
    let now = 1000
    const squad = new Squad({ store: beta, botName: () => 'Beta', doing: () => ({ state: 'idle' }), body: { set: async () => {} }, log: () => {}, now: () => now })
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
