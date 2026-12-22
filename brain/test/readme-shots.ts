// Takes the picture of the panel's chat page that the README shows, once per language: docs/img/panel-chat.png for
// README.md and docs/img/panel-chat.zh.png for README.zh-CN.md.
//
//   pnpm build:panel && node test/readme-shots.ts [--out ../docs/img] [--chrome <a Chrome>] [--trace]
//
// Everything in the picture is made up here, so that it can stand in a public README: a mock body with three bots
// (Alu leading Beta and Gamma) and the owner Steve, three real brains (src/main.ts) with data directories in the
// system's temporary directory, and a mock model per bot that answers by the script below. The same session is played
// in each language, with the bots and the panel set to it; panel-shots.ts then takes the picture with a headless
// Chrome, and ImageMagick (when installed) reduces it to a palette. All ports are assigned by the system, and
// everything is stopped and deleted afterwards.
// --trace prints what each line was asked and whether the script had an answer.

import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MockBridge } from './mock-bridge.ts'
import { MockLlm, isTalkLine } from './mock-llm.ts'
import type { MockReply, Responder } from './mock-llm.ts'

type Json = Record<string, any>
type Lang = 'eng' | 'zho'

const BRAIN = path.resolve(import.meta.dirname, '..')
const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`)
  return i !== -1 && process.argv[i + 1] !== undefined ? process.argv[i + 1]! : fallback
}
const OUT = path.resolve(arg('out', path.join(BRAIN, '../docs/img')))
const CHROME = arg('chrome', '')
const TRACE = process.argv.includes('--trace')
const OWNER = 'Steve'
const LEADER = 'Alu'
const MEMBERS = ['Beta', 'Gamma']

// What the mock body has (mock-bridge.ts): a chest with 8 steel ingots, drawers full of cobblestone, an MV lathe
const GT = 'gregtech:gt.metaitem.01'
const CHEST = { x: 12, y: 64, z: -4 }
const DRAWERS = { x: 14, y: 64, z: -4 }
const LATHE = { x: 16, y: 64, z: -4 }

// ── The session, in each language ──

interface Session {
  file: string
  server: string
  provider: string
  /** The owner asks on the panel; the talk line answers and hands the job on; the work line does it and says how it went. */
  ask: string
  taken: string
  job: string
  plan: string
  done: string
  told: string
  /** The owner's second request: one part for the work line, one for Beta. */
  next: string
  todo: string
  todoNote: string
  toBeta: string
  nextJob: string
  nextTaken: string
  nextPlan: string
  betaJob: string
}

const SESSIONS: Record<Lang, Session> = {
  eng: {
    file: 'panel-chat.png',
    server: 'Demo server',
    provider: 'mock API',
    ask: 'We need steel rods for the motors. Can you turn the steel ingots in the chest into rods on the lathe?',
    taken: 'Sure: I will take the ingots out of the chest and run them through the lathe.',
    job: 'Steve wants steel rods for motors: take the 8 steel ingots from the chest at (12,64,-4) and turn them into rods on the lathe at (16,64,-4).',
    plan: 'The ingots first, then the lathe: one ingot gives one rod.',
    done: 'The lathe is done: 8 steel ingots became 8 steel rods and 16 small piles of steel dust. I am carrying all of it.',
    told: 'The rods are ready: 8 steel rods, plus 16 small piles of steel dust from the lathe. I am carrying them. Where should they go?',
    next: 'Put them back in the chest, then level the workshop floor. Beta can carry two stacks of cobblestone from the drawers to the chest for the paving.',
    todo: 'Pave the workshop floor',
    todoNote: 'Once the floor is level; Beta brings the cobblestone',
    toBeta: 'Steve wants the workshop floor paved. Carry 128 cobblestone from the drawers at (14,64,-4) to the chest at (12,64,-4).',
    nextJob: 'Put the 8 steel rods and the steel dust into the chest at (12,64,-4), then level the workshop floor, (20,-10) to (27,-3), at y=64.',
    nextTaken: 'The rods go back into the chest, then I level the floor. Beta is bringing the cobblestone, and the paving is on my todo list.',
    nextPlan: 'Rods and dust into the chest, then the floor.',
    betaJob: 'Alu passes on a job from Steve: carry 128 cobblestone from the drawers at (14,64,-4) to the chest at (12,64,-4).',
  },
  zho: {
    file: 'panel-chat.zh.png',
    server: '演示服',
    provider: '模拟接口',
    ask: '做马达要用钢杆。能把箱子里的钢锭用车床车成钢杆吗？',
    taken: '好：我把钢锭从箱子里拿出来，放进车床车。',
    job: 'Steve 要做马达用的钢杆：从 (12,64,-4) 的箱子里拿 8 个钢锭，在 (16,64,-4) 的车床上车成钢杆。',
    plan: '先拿钢锭，再上车床：一个钢锭出一根钢杆。',
    done: '车床车完了：8 个钢锭变成 8 根钢杆和 16 堆小撮钢粉，都在我身上。',
    told: '钢杆做好了：8 根钢杆，车床还多出 16 堆小撮钢粉，都在我身上。放到哪里？',
    next: '放回箱子里，然后把车间的地面整平。让 Beta 从抽屉里搬两组圆石到箱子里，铺地面用。',
    todo: '铺车间的地面',
    todoNote: '等地面整平以后；圆石由 Beta 搬来',
    toBeta: 'Steve 要铺车间的地面。从 (14,64,-4) 的抽屉里搬 128 个圆石到 (12,64,-4) 的箱子里。',
    nextJob: '把 8 根钢杆和钢粉放进 (12,64,-4) 的箱子，然后把车间的地面整平：(20,-10) 到 (27,-3)，y=64。',
    nextTaken: '钢杆先放回箱子，然后我去整平地面。Beta 在搬圆石，铺地面这件事我记到待办清单上了。',
    nextPlan: '钢杆和钢粉放进箱子，然后整地面。',
    betaJob: 'Alu 转达 Steve 交代的事：从 (14,64,-4) 的抽屉里搬 128 个圆石到 (12,64,-4) 的箱子里。',
  },
}

// ── The mock model: a line answers with the first unused rule that fits what it was just given ──

/** when: words that are in what the turn has to deal with, or 'tool' for the step after a tool result. */
type Rule = { line: 'talk' | 'work'; when: string | RegExp; reply: MockReply }

const TO_HANDLE = /\[(?:For you to handle|需要你处理的事)\]/
const BACKGROUND = /\[(?:Recent events|Current state|最近发生的事|当前状态)/

function scripted(who: string, rules: Rule[]): Responder {
  return (req) => {
    const messages: Json[] = Array.isArray(req.body?.messages) ? req.body.messages : []
    if (!Array.isArray(req.body?.tools) || req.body.tools.length === 0) return { text: 'pong' }
    const line = isTalkLine(req) ? 'talk' : 'work'
    const last = messages.at(-1)
    const text = typeof last?.content === 'string' ? last.content : ''
    const afterTool = last?.role === 'tool'
    const given = afterTool ? '' : (text.split(TO_HANDLE).at(-1)?.split(BACKGROUND)[0] ?? '')
    const fits = (when: Rule['when']): boolean => (when === 'tool' ? afterTool : !afterTool && (typeof when === 'string' ? given.includes(when) : when.test(given)))
    const at = rules.findIndex((r) => r.line === line && fits(r.when))
    if (TRACE) console.log(`[${who} ${line}] ${at < 0 ? 'no rule' : `rule ${String(rules[at]!.when).slice(0, 24)}`}: ${(afterTool ? text : given).trim().slice(0, 300)}`)
    // Nothing in the script: the line ends its turn without a word
    return at < 0 ? { text: '', usage: line === 'talk' ? talkUse(5) : workUse(7), delayMs: 900 } : rules.splice(at, 1)[0]!.reply
  }
}

const talkUse = (output: number) => ({ input: 7400, output, cacheRead: 6100 })
const workUse = (output: number) => ({ input: 41800, output, cacheRead: 39200 })

function leaderRules(s: Session): Rule[] {
  const ingots = [{ id: GT, meta: 11305, count: 8 }]
  return [
    { line: 'talk', when: s.ask, reply: { text: s.taken, toolCalls: [{ name: 'tell_worker', input: { text: s.job } }], usage: talkUse(96), delayMs: 1900 } },
    { line: 'work', when: s.job, reply: { text: s.plan, toolCalls: [{ name: 'withdraw_items', input: { container: CHEST, items: ingots } }, { name: 'process_items', input: { machine: LATHE, inputs: ingots, queue: true } }], usage: workUse(212), delayMs: 3400 } },
    // The lathe's task is the second to end: what the work line leaves then goes to the talk line
    { line: 'work', when: /\(process\)|（process）/, reply: { text: s.done, usage: workUse(74), delayMs: 2300 } },
    { line: 'talk', when: s.done, reply: { text: s.told, usage: talkUse(58), delayMs: 1600 } },
    {
      line: 'talk',
      when: s.next,
      reply: {
        toolCalls: [
          { name: 'todo', input: { add: [{ text: s.todo, note: s.todoNote }] } },
          { name: 'whisper', input: { player: 'Beta', message: s.toBeta } },
          { name: 'tell_worker', input: { text: s.nextJob } },
        ],
        usage: talkUse(171),
        delayMs: 2600,
      },
    },
    { line: 'talk', when: 'tool', reply: { text: '', usage: talkUse(4), delayMs: 700 } },
    { line: 'talk', when: 'tool', reply: { text: s.nextTaken, usage: talkUse(49), delayMs: 1400 } },
    { line: 'work', when: s.nextJob, reply: { text: s.nextPlan, toolCalls: [{ name: 'deposit_items', input: { container: CHEST, items: [{ id: GT, meta: 23305, count: 8 }, { id: GT, meta: 1305, count: 16 }] } }, { name: 'flatten_area', input: { x1: 20, z1: -10, x2: 27, z2: -3, y: 64, queue: true } }], usage: workUse(164), delayMs: 2800 } },
  ]
}

function betaRules(s: Session): Rule[] {
  return [
    { line: 'talk', when: s.toBeta, reply: { toolCalls: [{ name: 'tell_worker', input: { text: s.betaJob } }], usage: talkUse(63), delayMs: 1500 } },
    { line: 'work', when: s.betaJob, reply: { toolCalls: [{ name: 'haul_items', input: { from: DRAWERS, to: CHEST, items: [{ id: 'minecraft:cobblestone', count: 128 }] } }], usage: workUse(88), delayMs: 2400 } },
  ]
}

// ── One session: start everything, play it, take the picture, stop everything ──

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function ended(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve() : child.once('exit', () => resolve())))
}

async function shoot(lang: Lang): Promise<void> {
  const s = SESSIONS[lang]
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readme-shots-'))
  const password = crypto.randomBytes(12).toString('hex')
  // The mock body ends fetching and storing by itself; the other tasks run until the script ends them, so hauling and
  // flattening are still under way in the picture
  const bridge = new MockBridge({ bots: [LEADER, ...MEMBERS] })
  const bridgePort = await bridge.start()
  const models: MockLlm[] = []
  const brains: ChildProcess[] = []
  try {
    const start = async (name: string, role: 'leader' | 'member', rules: Rule[]): Promise<{ panel: string; model: string }> => {
      const data = path.join(dir, name.toLowerCase())
      fs.mkdirSync(data, { recursive: true, mode: 0o700 })
      fs.writeFileSync(path.join(data, 'squad-id'), name.toLowerCase())
      fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ bot: { name, language: lang, owners: [OWNER], environment: { name: s.server, rules: '' } }, panel: { password } }), { mode: 0o600 })
      const llm = new MockLlm()
      llm.fallback = scripted(name, rules)
      models.push(llm)
      const model = `http://127.0.0.1:${await llm.start()}/v1`
      const child = spawn(process.execPath, ['--disable-sigusr1', 'src/main.ts'], {
        cwd: BRAIN,
        env: { ...process.env, AIPLAYER_DATA_DIR: data, AIPLAYER_PANEL_HOST: '127.0.0.1', AIPLAYER_PANEL_PORT: '0', AIPLAYER_BRIDGE_PORT: String(bridgePort), AIPLAYER_BRIDGE_TOKEN: bridge.token, AIPLAYER_PACKDATA: path.join(dir, 'no-packdata'), AIPLAYER_SQUAD_DIR: path.join(dir, 'squad'), AIPLAYER_SQUAD_ROLE: role },
        stdio: ['ignore', 'pipe', 'inherit'],
      })
      brains.push(child)
      const panel = await new Promise<string>((resolve, reject) => {
        let seen = ''
        child.stdout!.on('data', (chunk: Buffer) => {
          seen += chunk.toString()
          const address = /panel address: (http:\/\/[^/\s]+)\//.exec(seen)
          if (address) resolve(address[1]!)
        })
        child.once('exit', (code) => reject(new Error(`The brain of ${name} exited (${code}):\n${seen}`)))
      })
      return { panel, model }
    }
    const leader = await start(LEADER, 'leader', leaderRules(s))
    const members = [await start('Beta', 'member', betaRules(s)), await start('Gamma', 'member', [])]

    // Log in on the leader's panel and give every bot the mock model, the members through the leader as the owner would
    const login = await fetch(`${leader.panel}/api/login`, { method: 'POST', headers: { origin: leader.panel, 'content-type': 'application/json' }, body: JSON.stringify({ password }) })
    const cookie = login.headers.getSetCookie()[0]?.split(';')[0] ?? ''
    const post = async (route: string, body: unknown): Promise<Json> => {
      const res = await fetch(`${leader.panel}${route}`, { method: 'POST', headers: { cookie, origin: leader.panel, 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return (await res.json()) as Json
    }
    const provider = (model: string) => ({ kind: 'openai-chat', label: s.provider, baseUrl: model, apiKey: 'sk-mock-not-a-real-key', model: 'mock-model' })
    await post('/api/providers', provider(leader.model))
    for (const [n, name] of MEMBERS.entries()) {
      for (let tries = 0; ; tries++) {
        const added = await post(`/bots/${name.toLowerCase()}/api/providers`, provider(members[n]!.model))
        if (added.provider) break
        if (tries === 40) throw new Error(`Could not give ${name} a model: ${JSON.stringify(added)}`)
        await sleep(250)
      }
    }

    /** Waits until no model has been asked anything for a while: every line has finished what it was doing. */
    const settled = async (quietMs: number): Promise<void> => {
      const lastAsked = (): number => Math.max(0, ...models.map((m) => m.requests.at(-1)?.at ?? 0))
      const before = models.reduce((n, m) => n + m.requests.length, 0)
      const deadline = Date.now() + 90_000
      while (models.reduce((n, m) => n + m.requests.length, 0) === before || Date.now() - lastAsked() < quietMs) {
        if (Date.now() > deadline) throw new Error('The session did not go on: run with --trace to see what each line was asked')
        await sleep(200)
      }
    }
    await post('/api/command', { text: s.ask })
    // The lathe takes a moment, then the script ends its task as the game would
    const alu = bridge.bots.get(LEADER)!
    for (const deadline = Date.now() + 60_000; alu.task?.type !== 'process'; await sleep(200)) if (Date.now() > deadline) throw new Error('The lathe never started: run with --trace to see what each line was asked')
    await sleep(5000)
    bridge.completeTask(LEADER)
    await settled(8000)
    await post('/api/command', { text: s.next })
    await settled(6000)

    const plan = [{ size: [1440, 1060], scale: 2 }, { eval: `localStorage.setItem('panel.lang', '${lang}')` }, { reload: true }, { waitFor: '.roster' }, { goto: '#chat' }, { wait: 2000 }, { shot: s.file }]
    const shots = spawn(process.execPath, ['test/panel-shots.ts', '--base', leader.panel, '--out', OUT, '--password', password, ...(CHROME ? ['--chrome', CHROME] : []), '--plan', JSON.stringify(plan)], { cwd: BRAIN, stdio: 'inherit' })
    await ended(shots)
    if (shots.exitCode !== 0) throw new Error(`panel-shots.ts failed (${shots.exitCode})`)
    // A palette of 128 colors is enough for the panel and makes the file a third of the size
    const file = path.join(OUT, s.file)
    const smaller = spawnSync('magick', [file, '-dither', 'None', '-colors', '128', '-strip', '-define', 'png:compression-level=9', `PNG8:${file}`])
    if (smaller.status !== 0) console.log(`${s.file} is left as Chrome wrote it: ImageMagick (magick) did not run`)
  } finally {
    for (const brain of brains) brain.kill('SIGTERM')
    await Promise.all(brains.map(ended))
    await Promise.all(models.map((m) => m.stop()))
    await bridge.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  if (!fs.existsSync(path.join(BRAIN, 'panel/out/index.html'))) throw new Error('The panel is not built: run pnpm build:panel first')
  for (const lang of ['eng', 'zho'] as const) await shoot(lang)
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exitCode = 1
})
