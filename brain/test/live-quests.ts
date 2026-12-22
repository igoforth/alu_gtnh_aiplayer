// Checks feedback entry f23 against the test server: holding the quest book it couldn't open the GUI, couldn't hand
// in tasks that take the items, tick checkboxes or claim rewards.
// It goes through the brain's tools (open_screen, get_quest, quest_book, find_quests), just as the model uses them;
// the body does the quest book client's half for it.
// The mock model service answers the work line by script: each step looks at the previous result before deciding, and
// the talk line only relays. The brain is a really started process (src/main.ts)
// connected to this checkout's test server (live-brain.ts), with the local Chinese quest book data.
//
//   LIVE_PANEL_PORT=… LIVE_LLM_PORT=… node test/live-quests.ts [--transcript /tmp/quests-model.txt]
//
// One run:
//   1. open_screen with the quest book in hand: it says clearly that this GUI is drawn only in the client and doesn't
//      wait for nothing.
//   2. "Sticks and Stones" (2): carrying 9 gravel and 7 logs; get_quest shows its own, submit (which takes 2
//      logs), wait for the quest book to mark it complete, claim the reward (torches, coins).
//   3. Checkboxes: tick "Mushroom Island?" (72a) and wait for it to be marked complete; "Ready to Go!" (f)
//      is still locked, the tick is accepted, and it says that it counts once unlocked.
//   4. Choosing a reward: "GT6 Style Wires and Cables" (47b, whose rewards are stored in the quest book
//      under the numbers 1, 3 and 4, not consecutive) is ticked first; claiming without choice can't be pressed
//      and lists the options; with choice 2 it gets 8 rubber sap.
// Requirement: the test server is running. The script brings the bot online itself, clears its quest progress with
// rcon (bq_admin reset all), gives it items
// and marks 43 (the prerequisite of 47b) complete directly. Not part of npm test; no real model API is used.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BridgeApi } from '../src/bridge/api.ts'
import { BridgeClient } from '../src/bridge/client.ts'
import { TESTSERVER_BRIDGE_PORT, TOKEN_FILE, lastTurnText, rcon, say, sleep, stamp, startBrain, until } from './live-brain.ts'
import type { Step } from './live-brain.ts'
import { MockLlm, talkRelay } from './mock-llm.ts'
import type { MockReply, RecordedLlmRequest } from './mock-llm.ts'

const BOT = process.env.LIVE_BOT ?? 'Alu'
const PANEL_PORT = Number(process.env.LIVE_PANEL_PORT ?? 28771)
const LLM_PORT = Number(process.env.LIVE_LLM_PORT ?? 25610)
const ARGS = process.argv.slice(2)
const TRANSCRIPT = ARGS.includes('--transcript') ? ARGS[ARGS.indexOf('--transcript') + 1] : undefined

/**
 * The quest id bq_admin accepts: the 16 bytes of the UUID in base64 (URL safe). The UUID of an old quest is
 * 00000000-0000-0000-0000-<hexadecimal number>.
 */
function bqId(short: string): string {
  const hex = short.length <= 12 ? `${'0'.repeat(20)}${short.padStart(12, '0')}` : short.replace(/-/g, '')
  return Buffer.from(hex, 'hex').toString('base64url')
}

async function main(): Promise<number> {
  const observer = new BridgeClient({
    address: () => ({ host: '127.0.0.1', port: TESTSERVER_BRIDGE_PORT }),
    token: () => fs.readFileSync(TOKEN_FILE, 'utf8').trim(),
    clientName: 'live-quests-driver',
    reconnectMinMs: 500,
    reconnectMaxMs: 3000,
  })
  observer.start()
  const game = new BridgeApi(observer)
  await until(`connected to the test server's bridge (127.0.0.1:${TESTSERVER_BRIDGE_PORT})`, () => observer.isConnected(), 8000)
  if (!(await game.botStatus(BOT).catch(() => ({ online: false }))).online) await game.botSpawn({ name: BOT })
  await game.taskCancel(BOT)

  // ── The fixture: progress cleared; carrying a quest book, 9 gravel and 7 logs; 8 dirt complete "Your First
  // Night" (0) by itself, which unlocks 2 ──
  say((await rcon(`bq_admin reset all ${BOT}`)).out)
  for (const id of ['questbook:ItemQuestBook', 'minecraft:gravel', 'minecraft:log', 'minecraft:dirt', 'minecraft:torch', 'dreamcraft:CoinSurvivor', 'gregtech:gt.metaitem.01']) await rcon(`clear ${BOT} ${id}`)
  say((await rcon(`give ${BOT} questbook:ItemQuestBook 1`)).out)
  say((await rcon(`give ${BOT} minecraft:gravel 9`)).out)
  say((await rcon(`give ${BOT} minecraft:log 7`)).out)
  await sleep(1500)
  say((await rcon(`give ${BOT} minecraft:dirt 8`)).out)
  // For a player who just came online the quest book takes a while (at most 10 seconds) to count quests without
  // prerequisites as "in progress", and until then it doesn't look when the inventory changes. Another change makes
  // it look
  await until(
    '"Your First Night" (0) completed by itself',
    async () => {
      if ((await game.questProgress(BOT)).completed?.includes('0')) return true
      await rcon(`give ${BOT} minecraft:dirt 1`)
      return false
    },
    30_000,
    3000,
  )
  say((await rcon(`bq_admin complete ${bqId('43')} ${BOT}`)).out)

  // ── Mock model and brain ──
  const llm = new MockLlm()
  llm.fallback = (req) => (Array.isArray(req.body?.tools) && req.body.tools.length > 0 ? { text: '' } : { text: '(summary written by the live script)' })
  await llm.start(LLM_PORT)
  const talkLlm = new MockLlm()
  talkLlm.fallback = talkRelay()
  await talkLlm.start(LLM_PORT + 1)
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiplayer-live-quests-'))
  fs.chmodSync(dataDir, 0o700)
  const brain = await startBrain(dataDir, undefined, PANEL_PORT)
  say(`The brain has started, panel ${brain.origin}, data directory ${dataDir}`)

  const problems: string[] = []
  const seenBy: Record<string, string> = {}
  let calls = 0
  if (TRANSCRIPT) fs.writeFileSync(TRANSCRIPT, `Quest book, live run ${new Date().toLocaleString('en-GB')}\n`)
  const step = (s: Step) => (req: RecordedLlmRequest): MockReply => {
    const seen = lastTurnText(req)
    let reply: MockReply
    try {
      reply = typeof s === 'function' ? s(seen, req) : s
    } catch (e) {
      problems.push(e instanceof Error ? e.message : String(e))
      reply = { text: '' }
    }
    calls++
    if (TRANSCRIPT) {
      const did = [reply.text ? `text: ${reply.text}` : '', ...(reply.toolCalls ?? []).map((c) => `call ${c.name} ${JSON.stringify(c.input ?? {})}`)].filter(Boolean)
      fs.appendFileSync(TRANSCRIPT, `\n━━━ Work line, call ${calls} (${stamp()}) ━━━\n[What it saw (the last message)]\n${seen}\n[Its reply]\n${did.join('\n') || '(empty text, the turn ends)'}\n`)
    }
    return reply
  }
  const expect = (text: string, re: RegExp, what: string): RegExpExecArray => {
    const m = re.exec(text)
    if (!m) throw new Error(`${what}: the result has no ${re}; what it saw was ${text.slice(0, 900)}`)
    return m
  }
  const call = (name: string, input: unknown): MockReply => ({ toolCalls: [{ name, input }] })
  /**
   * Handed in and ticked: when the quest book marks it complete within 4 seconds, it says so truthfully, and when it
   * doesn't, that too; both are true, and which one it was is noted.
   */
  const settled = (seen: string, quest: string): void => {
    const m = /the quest book marked the quest (complete, reward unclaimed|complete) ([\d.]+) s later|had not marked the quest complete within/.exec(seen)
    if (!m) throw new Error(`${quest}: it does not say whether the quest book marked it complete; what it saw was ${seen.slice(0, 600)}`)
    seenBy[quest] = m[1] ? `the quest book marked it ${m[1]} after ${m[2]} seconds` : 'the quest book had not marked it complete within 4 seconds (and it said so)'
  }

  llm.enqueue(
    step(call('open_screen', { item: { id: 'questbook:ItemQuestBook' } })),
    step((seen) => {
      expect(seen, /^No screen opened, and none will: the quest book \(BetterQuesting\) is a screen drawn only by the game client.*Instead, quest_book does what its buttons do/m, 'the quest book screen does not open, and it says so')
      return call('get_quest', { id: '2', player: BOT })
    }),
    step((seen) => {
      expect(seen, new RegExp(`The quest's buttons in ${BOT}'s quest book now: Detect/Submit can be pressed, Claim is greyed out \\(quest_book presses them for you\\)\\.`), 'what the two buttons look like')
      expect(seen, /^- task 2: retrieval, the items are taken when handed in: 2× minecraft:log .*\[not done; so far 0\/2\]$/m, 'the subtask whose items are taken is not handed in yet')
      return call('quest_book', { id: '2', action: 'submit' })
    }),
    step((seen) => {
      expect(seen, /^Handed in \(taken from your inventory\): 2× minecraft:log/m, 'handed in 2 logs')
      // The task that doesn't take the items is counted by the quest book itself as soon as the inventory changes
      // (which the fixture did), or it may be this very press that counted it
      expect(seen, /^- task 1 \(retrieval\): done( \(was not done\))?; 9\/9, 5\/5( \(was 0\/9, 0\/5\))?$/m, 'the first subtask was counted')
      expect(seen, /^- task 2 \(retrieval\): done \(was not done\); 2\/2 \(was 0\/2\)$/m, 'the second subtask was handed in')
      settled(seen, 'Sticks and Stones (submit)')
      return call('quest_book', { id: '2', action: 'claim' })
    }),
    step((seen) => {
      expect(seen, /^Received: .*1× minecraft:torch/m, 'received torches')
      expect(seen, /dreamcraft:CoinSurvivor/, 'received coins')
      expect(seen, /^Its state for you: complete \(was complete, reward unclaimed\)\.$/m, 'claimed')
      return call('quest_book', { id: '72a', action: 'tick' })
    }),
    step((seen) => {
      expect(seen, /^Ticked task 1 on quest 72a/m, 'ticked')
      expect(seen, /^- task 1 \(checkbox\): done \(was not done\)$/m, 'the tick is set')
      settled(seen, 'Mushroom Island? (tick)')
      return call('quest_book', { id: 'f', action: 'tick' })
    }),
    step((seen) => {
      expect(seen, /^Its state for you: locked\.$/m, 'still locked')
      expect(seen, /^Note: the quest is locked: the tick is kept and counts once the quest unlocks; it needs d /m, 'the tick is kept and counts once unlocked')
      return call('quest_book', { id: '47b', action: 'tick' })
    }),
    step((seen) => {
      settled(seen, 'GT6 Style Wires (tick)')
      return call('quest_book', { id: '47b', action: 'claim' })
    }),
    step((seen) => {
      expect(seen, /^Not pressed: the Claim button of quest 47b .* is greyed out in your quest book: a reward is one to pick from and nothing is picked yet/m, 'Claim is greyed out before picking')
      expect(seen, /^Reward 1 is one to pick: option 1: 1× enhancedlootbags:lootbag\/2.*, option 2: 8× gregtech:gt\.metaitem\.01\/2880/m, 'lists the two options')
      return call('quest_book', { id: '47b', action: 'claim', choice: 2 })
    }),
    step((seen) => {
      expect(seen, /^Picked option 2 of reward 1 \(8× gregtech:gt\.metaitem\.01\/2880/m, 'picked the second option')
      expect(seen, /^Received: .*8× gregtech:gt\.metaitem\.01\/2880/m, 'received 8 sticky resin')
      return call('find_quests', { state: 'unclaimed', player: BOT })
    }),
    step((seen) => {
      for (const id of ['2', '47b']) if (new RegExp(`^- ${id} `, 'm').test(seen)) throw new Error(`${id} is claimed and still among the unclaimed: ${seen.slice(0, 400)}`)
      return { text: 'Quest book: Sticks and Stones handed in and claimed; Mushroom Island ticked; Ready to Go is still locked and its tick is kept; for GT6 Style Wires I picked the second reward and claimed it.' }
    }),
  )
  const scripted = llm.remaining

  let code = 0
  try {
    const work = await brain.call('POST', '/providers', { kind: 'anthropic-messages', label: 'mock (work line script)', baseUrl: llm.anthropicBaseUrl, apiKey: 'sk-ant-live-fake-quests', model: 'scripted-work' })
    await brain.call('POST', '/models/use', { providerId: work.provider.id, modelId: work.provider.models[0].id, line: 'work' })
    const talk = await brain.call('POST', '/providers', { kind: 'anthropic-messages', label: 'talk line (relays only)', baseUrl: talkLlm.anthropicBaseUrl, apiKey: 'sk-ant-live-fake-talk', model: 'talk-relay' })
    await brain.call('POST', '/models/use', { providerId: talk.provider.id, modelId: talk.provider.models[0].id, line: 'talk' })
    await until('the brain connected to the test server', async () => (await brain.call('GET', '/overview')).bridge.state === 'connected', 10_000)
    say('Telling it on the panel: open your own quest book, hand in what can be handed in, tick what can be ticked, claim the rewards')
    await brain.call('POST', '/command', { text: "Open your own quest book: hand in quest 2 and claim it, tick 72a and f, tick 47b and claim its reward (pick the sticky resin)." })
    await until('script used up, brain idle', async () => {
      if (problems.length > 0) return true
      if (llm.remaining !== 0) return false
      const o = await brain.call('GET', '/overview')
      return o.agent.busy === false && o.agent.pending === 0 && o.talk.busy === false && o.talk.pending === 0
    }, 180_000, 500)
    await sleep(1000)
    if (problems.length > 0) throw new Error(problems.join(' ‖ '))
    const progress = await game.questProgress(BOT)
    say(`✔ All done: the work line called the model ${calls} times (${scripted} scripted steps). ${Object.entries(seenBy).map(([k, v]) => `${k}: ${v}`).join('; ')}`)
    say(`  ${BOT} has now completed: ${(progress.completed ?? []).join(', ')}; unclaimed: ${(progress.unclaimed ?? []).join(', ') || 'none'}`)
  } catch (e) {
    code = 1
    say(`✖ ${e instanceof Error ? e.message : String(e)}`)
    const log = await brain.call('GET', '/log').catch(() => ({ entries: [] }))
    for (const entry of (log.entries as { kind: string; who?: string; text: string }[]).slice(-16)) say(`  | ${entry.kind} ${entry.who ?? ''} ${entry.text.slice(0, 240)}`)
  } finally {
    brain.child.kill('SIGTERM')
    await brain.exited
    await llm.stop()
    await talkLlm.stop()
    observer.stop()
  }
  return code
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error('The live script itself failed:', e)
    process.exit(3)
  },
)
