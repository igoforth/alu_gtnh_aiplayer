// Trying it with a real model (not an automatic test and not part of npm test): what the talk line writes is only for
// the panel, and speaking in the game takes say.
// Usage: node test/eval-talk-channels.ts <config file> <provider id> [model id] [repetitions of each kind]
// Takes the real model of that provider in the config as the talk line with a fake game, and looks at whether it
// speaks in the game for several ways of being woken, what it says and what it writes.
import fs from 'node:fs'
import { createClient } from '../src/llm/index.ts'
import type { LlmClient } from '../src/llm/index.ts'
import { chat, makeAgent } from './agent-harness.ts'

const [cfgPath, providerId, modelId, timesArg] = process.argv.slice(2)
if (!cfgPath || !providerId) {
  console.error('usage: node test/eval-talk-channels.ts <config.json> <providerId> [modelId] [times]')
  process.exit(2)
}
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
const p = cfg.providers.find((x: { id: string }) => x.id === providerId)
const m = modelId ? p.models.find((x: { id: string }) => x.id === modelId) : p.models[0]
const client: LlmClient = createClient({ id: p.id, label: p.label, kind: p.kind, baseUrl: p.baseUrl, apiKey: p.apiKey, model: m.name, ...(m.extraBody ? { extraBody: m.extraBody } : {}) })
const times = Number(timesArg ?? 2)
console.log(`talk line model: ${p.label} / ${m.name}`)

type Case = { name: string; send: (h: ReturnType<typeof makeAgent>) => void }
const only = process.env.ONLY
const cases: Case[] = [
  { name: 'in-game chat from the owner', send: (h) => h.agent.handleEvent(chat('阿露', 'Alu, what are you up to right now')) },
  { name: 'in-game chat from another player', send: (h) => h.agent.handleEvent(chat('Gumi', 'Alu, do you get hungry')) },
  { name: 'whisper', send: (h) => h.agent.handleEvent({ type: 'whisper', time: Date.now(), from: 'Gumi', message: 'Just between us, how much floor did you lay today' }) },
  { name: 'panel', send: (h) => h.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: 'What are you doing right now' }) },
  { name: 'worker stopped and left a note', send: (h) => h.agent.handleEvent({ type: 'worker', time: Date.now(), kind: 'result', text: 'This stretch of floor is done: x=-616..-609, z72..79, 47 structural concrete placed, nothing dug; 1153 cells in total.' }) },
  { name: 'worker plain report (should not wake)', send: (h) => h.agent.handleEvent({ type: 'worker', time: Date.now(), kind: 'report', text: 'Next stretch x=-624..-617, z72..79: 41 empty cells.' }) },
]

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
for (const c of cases.filter((x) => !only || x.name.includes(only))) {
  for (let n = 0; n < times; n++) {
    const h = makeAgent({ talk: client as never, noModel: 'work' })
    c.send(h)
    await sleep(500)
    await Promise.race([h.agent.whenIdle(), sleep(120_000)])
    const said = h.game.callsOf('bot.chat').map((x) => `say "${String(x.message ?? x.text ?? '')}"`)
    const whispers = h.game.callsOf('bot.command').filter((x) => /^(tell|msg|w) /.test(String(x.command ?? ''))).map((x) => `whisper "${String(x.command)}"`)
    const replies = h.log.recent(0, 500).filter((e) => e.kind === 'reply').map((e) => `reply "${e.text}"`)
    const tools = h.log.recent(0, 500).filter((e) => e.kind === 'tool_call').map((e) => e.who)
    const turns = h.log.recent(0, 500).filter((e) => e.kind === 'turn' && /^Turn \d+ started/.test(e.text)).length
    console.log(`\n[${c.name} #${n + 1}] turns ${turns}; tools: ${tools.join(', ') || '-'}`)
    for (const line of [...said, ...whispers, ...replies]) console.log('  ' + line.slice(0, 200))
    if (said.length + whispers.length + replies.length === 0) console.log('  (nothing said or written)')
    await h.agent.stop()
  }
}
process.exit(0)
