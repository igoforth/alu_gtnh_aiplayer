// A squad of bots (docs/SQUAD.md): each bot is a whole brain of its own (the harness), and they meet only in the shared
// SQLite file, as separate processes would.

import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'vitest'
import { JOB_WAKES_PER_HOUR, SQUAD_GONE_MS, SquadRefused, SquadStore } from '../src/store/squad.ts'
import { MethodStore } from '../src/store/methods.ts'
import { LINE_TOOLS } from '../src/tools/index.ts'
import { chat, lineCalls, llmDown, makeAgent, reply, told } from './agent-harness.ts'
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
  t.onTestFinished(() => shared.cleanup())
  return { shared: shared.dir, make, alpha, beta }
}

/** The opening of the first request that has the text in it. */
function requestWith(llm: AgentHarness['llm'], text: string): string | undefined {
  return llm.requests.map((_, i) => llm.lastUserText(i)).find((opening) => opening.includes(text))
}

describe('a squad: jobs', () => {
  it('a job goes to the member and its result back to the line of the leader that gave it; both end up closed', async (t) => {
    const { alpha, beta } = squadOf(t)
    beta.h.llm.enqueue(reply('', [{ id: 'r1', name: 'report_job', input: { job: 1, state: 'done', text: '64 iron plates are in the chest at 10,64,10', say: '' } }]), reply('done'))
    const given = await lineCalls(alpha.h, 'work', 'assign_job', { to: 'beta', codename: 'Nightfall', text: 'Make 64 iron plates', say: '' })
    assert.equal(given.isError, false)
    assert.match(given.content, /^Job #1 "Nightfall" given to Beta\. What it asks/)
    await waitFor('the leader hears of the result', () => requestWith(alpha.h.llm, '64 iron plates are in the chest') !== undefined)
    assert.match(requestWith(beta.h.llm, 'Make 64 iron plates')!, /Your leader Alpha gives you job #1 "Nightfall": Make 64 iron plates/)
    assert.equal(alpha.store.job(1)!.state, 'done')
    assert.equal(alpha.store.openJobs().length, 0)
    // Neither talk line was woken: the leader's work line gave the job, and the member's result went to the leader
    await Promise.all([alpha.h.agent.whenIdle(), beta.h.agent.whenIdle()])
    assert.equal(beta.h.talk.requests.length, 0)
  })

  it('a question waits without reminders until the leader answers, and progress does not wake the leader', async (t) => {
    const { alpha, beta } = squadOf(t, { timing: { todoNudgeMs: 20 } })
    beta.h.llm.enqueue(
      reply('', [
        { id: 'p', name: 'report_job', input: { job: 1, state: 'progress', text: 'halfway there', say: '' } },
        { id: 'q', name: 'report_job', input: { job: 1, state: 'question', text: 'Which furnace may I use?', say: '' } },
      ]),
      reply('waiting'),
    )
    await lineCalls(alpha.h, 'talk', 'assign_job', { to: 'Beta', codename: 'Nightfall', text: 'Smelt the copper', say: '' }, 'Alpha, copper please')
    await waitFor('the question reached the talk line, which gave the job', () => requestWith(alpha.h.talk, 'Which furnace may I use?') !== undefined)
    assert.equal(alpha.h.llm.requests.length, 0)
    await beta.h.agent.whenIdle()
    const before = beta.h.llm.requests.length
    await sleep(150)
    assert.equal(beta.h.llm.requests.length, before)
    beta.h.llm.enqueue(reply('', [{ id: 'd', name: 'report_job', input: { job: 1, state: 'done', text: 'smelted', say: '' } }]), reply(''))
    const answered = await lineCalls(alpha.h, 'talk', 'job_message', { job: 1, text: 'The one at 5,64,5', say: '' }, 'Alpha, the one at 5,64,5')
    assert.match(answered.content, /It was waiting for an answer/)
    await waitFor('the job is done', () => alpha.store.job(1)!.state === 'done')
    assert.ok(requestWith(beta.h.llm, 'The one at 5,64,5'))
  })

  it('a member that stops with a job open is reminded of it; one that reported is not', async (t) => {
    const { alpha, beta } = squadOf(t, { timing: { todoNudgeMs: 20 } })
    beta.h.llm.enqueue(reply('I will do it later'), reply('', [{ id: 'f', name: 'report_job', input: { job: 1, state: 'failed', text: 'no copper anywhere', say: '' } }]), reply(''))
    alpha.store.assign('Beta', 'Nightfall', 'Fetch copper', 'work', Date.now())
    await waitFor('the job ended', () => alpha.store.job(1)!.state === 'failed')
    assert.match(requestWith(beta.h.llm, 'You have stopped')!, /#1 "Nightfall": Fetch copper/)
    await beta.h.agent.whenIdle()
    const n = beta.h.llm.requests.length
    await sleep(100)
    assert.equal(beta.h.llm.requests.length, n)
  })

  it('canceling with stop: true stops the body and tells the member; its claim for the job goes', async (t) => {
    const { alpha, beta } = squadOf(t)
    beta.store.claim('macerator 1,2,3', {}, Date.now())
    alpha.store.assign('Beta', 'Nightfall', 'Dig', 'work', Date.now())
    await waitFor('it started', () => requestWith(beta.h.llm, 'Dig') !== undefined)
    await beta.h.agent.whenIdle()
    beta.store.claim('macerator 1,2,3', { job: 1 }, Date.now())
    await lineCalls(alpha.h, 'work', 'cancel_job', { job: 1, reason: 'creepers', stop: true, say: '' })
    await waitFor('it was told', () => requestWith(beta.h.llm, 'creepers') !== undefined)
    assert.equal(beta.h.game.callsOf('task.cancel').length > 0, true)
    assert.deepEqual(alpha.store.claims(), [])
    assert.equal(alpha.store.job(1)!.state, 'canceled')
  })

  it('an order given while the member is down waits for it, and the leader is told so', async (t) => {
    const { alpha, beta, shared } = squadOf(t)
    await beta.h.agent.stop()
    const given = await lineCalls(alpha.h, 'work', 'assign_job', { to: 'Beta', codename: 'Nightfall', text: 'Chop wood', say: '' })
    assert.match(given.content, /Its brain is not running right now/)
    const back = new SquadStore(shared, { id: 'Beta', name: 'Beta', role: 'member' })
    t.onTestFinished(() => back.close())
    back.join(Date.now())
    const again = beta.h.restart({ squad: back })
    t.onTestFinished(() => again.agent.stop())
    await waitFor('it got the job', () => requestWith(again.llm, 'Chop wood') !== undefined)
  })

  it("a member's model outage reaches the leader for the open job", async (t) => {
    const { alpha, beta } = squadOf(t)
    beta.h.llm.enqueue(llmDown('auth'), llmDown('auth'), llmDown('auth'))
    alpha.store.assign('Beta', 'Nightfall', 'Dig', 'work', Date.now())
    await waitFor('the leader hears of it', () => alpha.h.llm.requests.some((_, i) => alpha.h.llm.lastUserText(i).includes('the program reports this for it')))
    assert.equal(alpha.store.job(1)!.state, 'open')
  })
})

describe('a squad: coming into the game', () => {
  it('a summoned member comes in and only then gets the job that waited; dismissed, it leaves', async (t) => {
    const calls: boolean[] = []
    let member: AgentHarness | undefined
    const { alpha, beta } = squadOf(t, {
      squadBody: {
        away: () => false,
        comeBack: async () => {},
        set: async (online) => {
          calls.push(online)
          member!.agent.handleEvent(online ? { type: 'spawned', time: Date.now() } : { type: 'despawned', time: Date.now(), reason: 'sent out' })
        },
      },
    })
    member = beta.h
    beta.h.agent.handleEvent({ type: 'despawned', time: Date.now(), reason: 'not needed' })
    await waitFor('the leader sees it is out', () => alpha.store.members().find((m) => m.name === 'Beta')!.doing.state === 'offline')
    const given = await lineCalls(alpha.h, 'work', 'assign_job', { to: 'Beta', codename: 'Nightfall', text: 'Dig a cellar', say: '' })
    assert.match(given.content, /It is not in the game/)
    await sleep(80)
    assert.equal(requestWith(beta.h.llm, 'Dig a cellar'), undefined)
    await lineCalls(alpha.h, 'work', 'summon', { name: 'beta', say: '' })
    await waitFor('it came in and got the job', () => requestWith(beta.h.llm, 'Dig a cellar') !== undefined)
    await lineCalls(alpha.h, 'work', 'summon', { name: 'Beta', leave: true, say: '' })
    await waitFor('it left', () => calls.length === 2)
    assert.deepEqual(calls, [true, false])
    assert.equal(beta.store.called(), undefined)
    assert.equal(alpha.store.job(1)!.state, 'open')
  })

  it('one that went offline by itself comes back for a job; a job taken back before it was seen leaves no trace', async (t) => {
    let away = true
    let back = 0
    let member: AgentHarness | undefined
    const { alpha, beta } = squadOf(t, {
      squadBody: {
        away: () => away,
        comeBack: async () => {
          back++
          away = false
          member!.agent.handleEvent({ type: 'spawned', time: Date.now() })
        },
        set: async () => {},
      },
    })
    member = beta.h
    beta.h.agent.handleEvent({ type: 'despawned', time: Date.now(), reason: 'idle' })
    alpha.store.assign('Beta', 'Nightfall', 'Chop wood', 'work', Date.now())
    await waitFor('it came back for the job', () => requestWith(beta.h.llm, 'Chop wood') !== undefined)
    assert.equal(back, 1)
    beta.h.agent.handleEvent({ type: 'despawned', time: Date.now(), reason: 'sent out' })
    const { id } = alpha.store.assign('Beta', 'Dawn', 'Never mind', 'work', Date.now())
    alpha.store.cancel(id, '', false, 'work', Date.now())
    assert.deepEqual(beta.store.waiting(), [])
  })

  it('a member whose brain is down cannot be summoned', (t) => {
    const { alpha, beta } = squadOf(t)
    beta.store.leave()
    assert.throws(() => alpha.store.summon('Beta', true, Date.now() + SQUAD_GONE_MS * 2), /only your owner can start it/)
  })
})

describe('a squad: what the players hear', () => {
  it('the line is said in public chat by the bot that acts, and the order itself is not', async (t) => {
    const { alpha, beta } = squadOf(t)
    beta.h.llm.enqueue(reply('', [{ id: 'r', name: 'report_job', input: { job: 1, state: 'done', text: 'chest at 10,64,10', say: 'It is done, Lady Alpha. Nightfall is yours to read.' } }]), reply(''))
    const given = await lineCalls(alpha.h, 'work', 'assign_job', { to: 'Beta', codename: 'Nightfall', text: 'Make 64 iron plates at 5,64,5', say: 'Beta, Nightfall begins. The rest is in the dossier.' })
    assert.match(given.content, /^Job #1 "Nightfall" given to Beta\..* Said in public chat\.$/)
    await waitFor('the job is done', () => alpha.store.job(1)!.state === 'done')
    await Promise.all([alpha.h.agent.whenIdle(), beta.h.agent.whenIdle()])
    assert.deepEqual(alpha.h.game.callsOf('bot.chat').map((c) => [c.bot, c.message]), [['Alpha', 'Beta, Nightfall begins. The rest is in the dossier.']])
    assert.deepEqual(beta.h.game.callsOf('bot.chat').map((c) => c.message), ['It is done, Lady Alpha. Nightfall is yours to read.'])
  })

  it('an order that cannot be said still counts, and a refused one is not said', async (t) => {
    const { alpha } = squadOf(t)
    alpha.h.game.handlers['bot.chat'] = () => {
      throw new Error('the body is away')
    }
    const given = await lineCalls(alpha.h, 'work', 'assign_job', { to: 'Beta', codename: 'Nightfall', text: 'Dig', say: 'Beta, dig.' })
    assert.equal(given.isError, false)
    assert.match(given.content, /^Job #1 "Nightfall" given.*The line was not said in chat: the body is away\.$/)
    alpha.h.game.handlers['bot.chat'] = () => ({})
    const said = alpha.h.game.callsOf('bot.chat').length
    const refused = await lineCalls(alpha.h, 'work', 'assign_job', { to: 'Nobody', codename: 'Nightfall', text: 'Dig', say: 'Nobody, dig.' })
    assert.equal(refused.isError, true)
    assert.equal(alpha.h.game.callsOf('bot.chat').length, said)
  })

  it("the squad's own chatter does not pile up in a member's conversation; another bot's does, as background", async (t) => {
    const { beta } = squadOf(t)
    const says = (player: string, message: string) => beta.h.agent.handleEvent({ type: 'chat', time: Date.now(), player, message, isBot: true })
    says('Alpha', 'Beta, see Nightfall')
    says('Stranger', 'hello all')
    beta.h.agent.handleEvent(chat('Steve', 'Beta hi'))
    await beta.h.agent.whenIdle()
    const seen = beta.h.talk.lastUserText(0)
    assert.equal(seen.includes('Nightfall'), false)
    assert.ok(seen.includes('hello all'))
    assert.ok(beta.h.chatLog.recent({ limit: 10 }).lines.some((l) => l.text.includes('Nightfall')))
  })
})

describe('a squad: what each sees', () => {
  it('the leader sees members and jobs in its state, a member its own jobs and what others claimed', async (t) => {
    const { alpha, beta } = squadOf(t)
    alpha.store.claim('lathe 9,64,9', {}, Date.now())
    beta.h.agent.handleEvent(told('look'))
    await beta.h.agent.whenIdle()
    const seen = beta.h.llm.lastUserText(0)
    assert.match(seen, /Jobs from your leader: none open/)
    assert.match(seen, /lathe 9,64,9 \(Alpha\)/)
    beta.store.beat('Beta', { state: 'task', detail: 'dig' }, Date.now())
    alpha.h.agent.handleEvent(told('look'))
    await alpha.h.agent.whenIdle()
    assert.match(alpha.h.llm.lastUserText(0), /Your squad:\n- Beta: .*no open job/)
    assert.match(alpha.h.llm.requests[0]!.system ?? '', /^# Your squad$/m)
  })

  it('each line has the tools of its role; a bot in no squad has none and its prompt says nothing of it', async (t) => {
    const { alpha, beta } = squadOf(t)
    const extra = async (h: AgentHarness, line: 'talk' | 'work'): Promise<string[]> => {
      h.agent.handleEvent(line === 'talk' ? chat('Steve', `${h.settings.botName} hi`) : told('hi'))
      await h.agent.whenIdle()
      const own = new Set(LINE_TOOLS[line].map((x) => x.name))
      return (line === 'talk' ? h.talk : h.llm).requests[0]!.tools!.map((x) => x.name).filter((n) => !own.has(n))
    }
    const lead = ['summon', 'assign_job', 'job_message', 'cancel_job', 'squad_status', 'claim']
    assert.deepEqual(await extra(alpha.h, 'talk'), lead)
    assert.deepEqual(await extra(alpha.h, 'work'), lead)
    assert.deepEqual(await extra(beta.h, 'talk'), ['squad_status'])
    assert.deepEqual(await extra(beta.h, 'work'), ['report_job', 'squad_status', 'claim'])
    const solo = makeAgent()
    t.onTestFinished(async () => {
      await solo.agent.stop()
      solo.cleanup()
    })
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

  it('refuses a second leader while the first one runs, a stranger, and a report on a job that is not yours', (t) => {
    const { dir, alpha, gamma } = stores(t)
    const second = new SquadStore(dir, { id: 'Zeta', name: 'Zeta', role: 'leader' })
    t.onTestFinished(() => second.close())
    assert.throws(() => second.join(2000), SquadRefused)
    second.join(1000 + SQUAD_GONE_MS)
    assert.throws(() => alpha.assign('Delta', 'Nightfall', 'x', 'work', 2000), /members: Beta, Gamma/)
    const job = alpha.assign('Beta', 'Nightfall', 'x', 'work', 2000)
    assert.throws(() => gamma.report(job.id, 'done', 'x', 2000), /Beta's, not yours/)
    assert.throws(() => alpha.assign('Gamma', 'nightfall', 'y', 'work', 2000), /already called "Nightfall"/)
    alpha.cancel(job.id, '', false, 'work', 3000)
    assert.throws(() => alpha.tell(job.id, 'x', 'work', 3000), /already canceled/)
  })

  it('one holder per claim, whatever the case; the leader can release it', (t) => {
    const { alpha, beta, gamma } = stores(t)
    beta.claim('Lathe 1,2,3', { note: 'rods' }, 1)
    assert.throws(() => gamma.claim('lathe 1,2,3', {}, 2), /claimed by Beta \(rods\)/)
    assert.throws(() => gamma.release('lathe 1,2,3'), SquadRefused)
    alpha.release('lathe 1,2,3')
    assert.equal(gamma.claim('lathe 1,2,3', {}, 3).by, 'Gamma')
  })

  it('stops waking after many questions and answers in an hour, but a result still wakes', (t) => {
    const { alpha, beta } = stores(t)
    const { id } = alpha.assign('Beta', 'Nightfall', 'x', 'work', 1000)
    for (let i = 0; i < JOB_WAKES_PER_HOUR / 2; i++) {
      assert.equal(beta.report(id, 'question', '?', 2000).wake, true)
      assert.equal(alpha.tell(id, '!', 'work', 2000).wake, true)
    }
    assert.equal(beta.report(id, 'question', '?', 3000).wake, false)
    assert.equal(beta.report(id, 'done', 'ok', 3000).wake, true)
  })

  it('a renamed bot keeps its jobs, messages and claims', (t) => {
    const { alpha, beta } = stores(t)
    const { id } = alpha.assign('Beta', 'Nightfall', 'x', 'work', 1000)
    beta.claim('a', {}, 1000)
    beta.beat('Epsilon', { state: 'idle' }, 2000)
    assert.equal(alpha.job(id)!.to, 'Epsilon')
    assert.equal(beta.waiting().length, 1)
    assert.equal(alpha.claims()[0]!.by, 'Epsilon')
    assert.deepEqual(alpha.members().map((m) => m.name), ['Alpha', 'Epsilon', 'Gamma'])
  })

  it('a bot renamed while its brain was down comes back as the same bot; a name in use is refused', (t) => {
    const { dir, alpha, beta } = stores(t)
    const { id } = alpha.assign('Beta', 'Nightfall', 'x', 'work', 1000)
    beta.leave()
    const back = new SquadStore(dir, { id: 'Beta', name: 'Epsilon', role: 'member' })
    t.onTestFinished(() => back.close())
    back.join(2000)
    assert.equal(back.openJobs()[0]?.id, id)
    assert.deepEqual(back.waiting().map((m) => m.text), ['x'])
    assert.deepEqual(alpha.members().map((m) => m.name), ['Alpha', 'Epsilon', 'Gamma'])
    assert.throws(() => back.beat('gamma', { state: 'idle' }, 3000), /already called gamma/)
    assert.equal(alpha.job(id)!.to, 'Epsilon')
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
