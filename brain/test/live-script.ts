// What the live scripts share that put a scripted model behind a real brain on the test server (live-tasks.ts,
// live-place.ts, live-wear.ts, live-quests.ts, live-process.ts and others): the arguments, a bridge connection of the
// script's own, the two mock model services, the steps of the work line's script with the transcript, and the run from
// configuring the models to stopping everything.
// Each step looks at the previous result before deciding, and the talk line only relays. The brain is a really started
// process (src/main.ts) connected to this checkout's test server (live-brain.ts). No real model API is used.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BridgeApi } from '../src/bridge/api.ts'
import { BridgeClient } from '../src/bridge/client.ts'
import type { BridgeClientOptions } from '../src/bridge/client.ts'
import { TESTSERVER_BRIDGE_PORT, TOKEN_FILE, lastTurnText, openRcon, say, sleep, stamp, startBrain, until } from './live-brain.ts'
import type { Brain, Step } from './live-brain.ts'
import { MockLlm, talkRelay } from './mock-llm.ts'
import type { MockReply, RecordedLlmRequest } from './mock-llm.ts'

export const BOT = process.env.LIVE_BOT ?? 'Alu'

export interface Pos {
  x: number
  y: number
  z: number
}

/** The value after a command line option. */
export const arg = (name: string): string | undefined => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined)

/** --at x,y,z (or LIVE_AT): where the scene is set up. */
export function sceneAt(): [number, number, number] {
  const at = (arg('--at') ?? process.env.LIVE_AT ?? '').split(',').map(Number)
  if (at.length !== 3 || at.some((n) => !Number.isInteger(n))) throw new Error('Give --at x,y,z: where to set the scene (the block the bot stands on)')
  return at as [number, number, number]
}

/** A bridge connection of the script's own to the test server, already started. */
export function observe(clientName: string, more: Partial<BridgeClientOptions> = {}): { observer: BridgeClient; game: BridgeApi } {
  const observer = new BridgeClient({
    address: () => ({ host: '127.0.0.1', port: TESTSERVER_BRIDGE_PORT }),
    token: () => fs.readFileSync(TOKEN_FILE, 'utf8').trim(),
    clientName,
    reconnectMinMs: 500,
    reconnectMaxMs: 3000,
    ...more,
  })
  observer.start()
  return { observer, game: new BridgeApi(observer) }
}

export const connected = (observer: BridgeClient): Promise<unknown> =>
  until(`connected to the test server's bridge (127.0.0.1:${TESTSERVER_BRIDGE_PORT})`, () => observer.isConnected(), 8000)

/** Adds a mock model service to the brain's providers and has a line use it. */
export async function useModel(brain: Brain, line: 'talk' | 'work', llm: MockLlm, label: string, model: string): Promise<void> {
  const { provider } = await brain.call('POST', '/providers', { kind: 'anthropic-messages', label, baseUrl: llm.anthropicBaseUrl, apiKey: `sk-ant-live-fake-${line}`, model })
  await brain.call('POST', '/models/use', { providerId: provider.id, modelId: provider.models[0].id, line })
}

/** Neither line is in a turn or has anything waiting. */
export async function brainIdle(brain: Brain): Promise<boolean> {
  const { agent, talk } = await brain.call('GET', '/overview')
  return [agent, talk].every((line) => line.busy === false && line.pending === 0)
}

/** The last entries of the brain's activity log, for when something went wrong. */
export async function sayLog(brain: Brain, entries = 16, indent = '  '): Promise<void> {
  const log = await brain.call('GET', '/log').catch(() => ({ entries: [] }))
  for (const entry of (log.entries as { kind: string; who?: string; text: string }[]).slice(-entries)) say(`${indent}| ${entry.kind} ${entry.who ?? ''} ${entry.text.slice(0, 400)}`)
}

/** The result matches, or an error that says what it was about. */
export function expect(text: string, re: RegExp, what: string): RegExpExecArray {
  const m = re.exec(text)
  if (!m) throw new Error(`${what}: the result has no ${re}; what it saw was ${text.slice(0, 1500)}`)
  return m
}

export const call = (name: string, input: unknown): MockReply => ({ toolCalls: [{ name, input }] })

/** The world is as it should be; `why` says what is wrong otherwise. */
export function check(ok: boolean, why: string): asserts ok {
  if (!ok) throw new Error(why)
}

/**
 * A scripted answer as the mock model gives it: it looks at what the line saw last; when that isn't as expected, that
 * goes to `problems` and the turn ends with an empty text (an error from the model service would put the brain into its
 * backoff for API failures). With a transcript file each step is written there.
 */
export function scripted(s: Step, problems: string[], transcript: string | undefined, title: (req: RecordedLlmRequest) => string): (req: RecordedLlmRequest) => MockReply {
  return (req) => {
    const seen = lastTurnText(req)
    let reply: MockReply
    try {
      reply = typeof s === 'function' ? s(seen, req) : s
    } catch (e) {
      problems.push(e instanceof Error ? e.message : String(e))
      reply = { text: '' }
    }
    if (transcript) {
      const did = [reply.text ? `text: ${reply.text}` : '', ...(reply.toolCalls ?? []).map((c) => `call ${c.name} ${JSON.stringify(c.input ?? {})}`)].filter(Boolean)
      fs.appendFileSync(transcript, `\n━━━ ${title(req)} ━━━\n[What it saw (the last message)]\n${seen}\n[Its reply]\n${did.join('\n') || '(empty text, the turn ends)'}\n`)
    }
    return reply
  }
}

export interface LiveScriptOptions {
  /** For the data directory and the bridge client's name. */
  name: string
  /** The first line of the transcript (--transcript FILE). */
  title: string
  /**
   * Several checkouts and services run on this machine at the same time: the panel and the two mock models each use a
   * fixed port (listening only on 127.0.0.1), which LIVE_PANEL_PORT and LIVE_LLM_PORT (and the one after it) change.
   */
  panelPort: number
  llmPort: number
}

/** One live run: a real brain with a script for its work line. */
export class LiveScript {
  readonly llm = new MockLlm()
  private readonly talk = new MockLlm()
  private readonly transcript = arg('--transcript')
  private readonly problems: string[] = []
  private calls = 0
  private steps = 0
  readonly name: string
  readonly observer: BridgeClient
  readonly game: BridgeApi
  brain!: Brain

  private constructor(name: string) {
    this.name = name
    const { observer, game } = observe(`live-${name}-driver`)
    this.observer = observer
    this.game = game
  }

  /** Connects to the test server; `prepare` sets up what has to be there before the brain starts. */
  static async open(opts: LiveScriptOptions, prepare: (game: BridgeApi) => Promise<void> = async () => {}): Promise<LiveScript> {
    const run = new LiveScript(opts.name)
    await connected(run.observer)
    await prepare(run.game)
    run.llm.fallback = (req) => (Array.isArray(req.body?.tools) && req.body.tools.length > 0 ? { text: '' } : { text: '(summary written by the live script)' })
    run.talk.fallback = talkRelay()
    const port = Number(process.env.LIVE_LLM_PORT ?? opts.llmPort)
    await run.llm.start(port)
    await run.talk.start(port + 1)
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `aiplayer-live-${opts.name}-`))
    fs.chmodSync(dataDir, 0o700)
    run.brain = await startBrain(dataDir, undefined, Number(process.env.LIVE_PANEL_PORT ?? opts.panelPort))
    say(`The brain has started, panel ${run.brain.origin}, data directory ${dataDir}`)
    if (run.transcript) fs.writeFileSync(run.transcript, `${opts.title}, live run ${new Date().toLocaleString('en-GB')}\n`)
    return run
  }

  /** Queues the work line's next answers. */
  script(...steps: Step[]): void {
    this.steps += steps.length
    this.llm.enqueue(...steps.map((s) => scripted(s, this.problems, this.transcript, () => `Work line, call ${++this.calls} (${stamp()})`)))
  }

  /** How the script went, for the last line. */
  summary(): string {
    return `the work line called the model ${this.calls} times (${this.steps} scripted steps)`
  }

  /** Brings the bot online with nothing at hand: no task and no open screen. */
  async spawn(): Promise<void> {
    await this.brain.call('POST', '/bot/spawn', {}).catch(() => undefined)
    await until(`${BOT} is online`, async () => (await this.game.botStatus(BOT)).online === true, 15_000)
    await this.game.taskCancel(BOT)
    await this.game.screenClose(BOT).catch(() => undefined)
  }

  /** Tells the bot something on the panel, and waits until the script is used up and the brain has nothing to do. */
  async tell(text: string, timeoutMs: number, settleMs = 1000): Promise<void> {
    say(`Telling it on the panel: ${text}`)
    await this.brain.call('POST', '/command', { text })
    await until('script used up, brain idle', async () => this.problems.length > 0 || (this.llm.remaining === 0 && (await brainIdle(this.brain))), timeoutMs, 500)
    await sleep(settleMs)
    if (this.problems.length > 0) throw new Error(this.problems.join(' ‖ '))
  }

  /** Configures the two models, runs `body`, and stops everything; returns the exit code. */
  async play(body: () => Promise<void>, atEnd: () => Promise<void> = async () => {}): Promise<number> {
    let code = 0
    try {
      await useModel(this.brain, 'work', this.llm, 'mock (work line script)', 'scripted-work')
      await useModel(this.brain, 'talk', this.talk, 'talk line (relays only)', 'talk-relay')
      await until('the brain connected to the test server', async () => (await this.brain.call('GET', '/overview')).bridge.state === 'connected', 10_000)
      await body()
    } catch (e) {
      code = 1
      say(`✖ ${e instanceof Error ? e.message : String(e)}`)
      await sayLog(this.brain)
    } finally {
      await atEnd()
      this.brain.child.kill('SIGTERM')
      await this.brain.exited
      await this.llm.stop()
      await this.talk.stop()
      this.observer.stop()
    }
    return code
  }
}

export interface SceneTools {
  send(command: string): Promise<string>
  set(at: Pos, block: string, meta?: number, nbt?: string): Promise<string>
  /** As set, and it has to have been placed. */
  place(at: Pos, block: string, meta?: number, nbt?: string): Promise<void>
  /** Every cell between two corners, by `block`. */
  fill(from: Pos, to: Pos, block: (at: Pos) => string): Promise<void>
  /** Teleports the bot there with an empty inventory and gives it these ("id count meta"). */
  equip(at: Pos, items: string[]): Promise<void>
}

/** Sets up a scene over one rcon connection, one command after another (with several open the server drops some). */
export async function setScene(build: (scene: SceneTools) => Promise<void>): Promise<void> {
  const rcon = await openRcon()
  const scene: SceneTools = {
    send: (command) => rcon.send(command),
    set: (at, block, meta = 0, nbt = '') => rcon.send(`setblock ${at.x} ${at.y} ${at.z} ${block} ${meta} replace${nbt ? ` ${nbt}` : ''}`),
    place: async (at, block, meta, nbt) => {
      const placed = await scene.set(at, block, meta, nbt)
      check(/placed/i.test(placed) && !/couldn't/i.test(placed), `placing ${block} at (${at.x},${at.y},${at.z}): ${placed}`)
    },
    fill: async (from, to, block) => {
      for (let y = from.y; y <= to.y; y++) for (let x = from.x; x <= to.x; x++) for (let z = from.z; z <= to.z; z++) await scene.set({ x, y, z }, block({ x, y, z }))
    },
    equip: async (at, items) => {
      say(await rcon.send(`tp ${BOT} ${at.x} ${at.y} ${at.z}`))
      await rcon.send(`clear ${BOT}`)
      for (const item of items) say(await rcon.send(`give ${BOT} ${item}`))
    },
  }
  try {
    await build(scene)
  } finally {
    rcon.close()
  }
}

/** Runs a live script's main function: its result is the exit code. */
export function runLive(main: () => Promise<number>): void {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error('The live script itself failed:', e)
      process.exit(3)
    },
  )
}
