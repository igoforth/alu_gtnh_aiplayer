// A real brain (src/main.ts) as a child process, and the scene around it that end-to-end tests play in: a mock bridge
// for the game, and a mock model service for each line.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { testEnd, tmpDir, waitFor } from './helpers.ts'
import type { Pending } from './helpers.ts'
import { MockBridge } from './mock-bridge.ts'
import type { MockBridgeOptions } from './mock-bridge.ts'
import { MockLlm, talkRelay } from './mock-llm.ts'
import { panelClient } from './panel-harness.ts'

export const BRAIN_ROOT = path.resolve(import.meta.dirname, '..')

export interface Brain {
  child: ChildProcess
  output: () => string
  exited: Promise<number | null>
  /** What a failed assertion ends with. */
  diag: () => string
  /** waitFor with the brain's output in the error. */
  until: <T>(what: string, probe: () => Pending<T> | Promise<Pending<T>>, timeoutMs?: number) => Promise<T>
}

/**
 * Starts a brain with nothing of the calling environment's own bridge settings. stdin: standard input is a pipe, as
 * when the mod starts it. root: another brain than this checkout's, e.g. a packed one.
 */
export function spawnBrain(env: NodeJS.ProcessEnv, opts: { root?: string; cwd?: string; stdin?: boolean } = {}): Brain {
  const base = { ...process.env }
  for (const key of ['NODE_USE_ENV_PROXY', 'AIPLAYER_BRIDGE_TOKEN', 'AIPLAYER_BRIDGE_TOKEN_FILE', 'AIPLAYER_MANAGED']) delete base[key]
  const root = opts.root ?? BRAIN_ROOT
  const child = spawn(process.execPath, ['--disable-sigusr1', path.join(root, 'src/main.ts')], {
    cwd: opts.cwd ?? root,
    env: { ...base, AIPLAYER_PANEL_HOST: '127.0.0.1', AIPLAYER_PANEL_PORT: '0', AIPLAYER_BRIDGE_HOST: '127.0.0.1', ...env },
    stdio: [opts.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout!.on('data', (d: Buffer) => (out += d.toString()))
  child.stderr!.on('data', (d: Buffer) => (out += d.toString()))
  // The brain may be gone before the test writes to it
  child.stdin?.on('error', () => {})
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))
  testEnd.register(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
  })
  const diag = () => `\n--- brain output ---\n${out}`
  return { child, output: () => out, exited, diag, until: (what, probe, timeoutMs = 10_000) => waitFor(what, probe, timeoutMs).catch((e) => assert.fail(`${e.message}${diag()}`)) }
}

/** The panel's address in the startup output. */
export const panelOrigin = (output: string): string | undefined => /panel address: (http:\/\/127\.0\.0\.1:\d+)\//.exec(output)?.[1]

/** A provider for the config file, answered by a mock model service. */
export const mockProvider = (llm: MockLlm, more: Record<string, unknown> = {}) => ({
  id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-e2e', ...more,
})

const PASSWORD = 'preset-password-for-e2e'

export interface SceneStart {
  /**
   * Parts of config.json besides the panel password and the provider (the anthropic-compatible mock by default);
   * asked for once the services run, because it may name their addresses.
   */
  config?: () => Record<string, unknown>
  /** Without it the data directory stays as the test left it: a first start, or data from an older version. */
  configured?: boolean
  /** false: no model service of the talk line's own, both lines use the one provider. */
  talkModel?: boolean
  packdata?: string
  language?: 'eng' | 'zho'
}

/** Everything around one brain: set up `bridge` and the data in `dir`, then start(). Cleaned up when the test ends. */
export class Scene {
  readonly dir = tmpDir('aiplayer-e2e-').dir
  readonly bridge: MockBridge
  /** The work line's model service. */
  readonly llm = new MockLlm()
  /**
   * The talk line's: it only relays (talkRelay in mock-llm.ts). What the owner says it hands to the work line
   * unchanged, and what the work line sends it whispers to Steve. These scenarios show how the work line gets things
   * done; how the two lines exchange messages is in lines.test.ts and the first scenario of e2e.test.ts.
   */
  readonly talk = new MockLlm()
  brain!: Brain
  /** config.json as it was when the brain first started. */
  startConfig = ''
  private launch!: () => Brain
  private readonly client = panelClient(() => panelOrigin(this.brain.output())!, () => this.config().panel.password)

  constructor(opts: MockBridgeOptions = { bots: ['Alu'] }) {
    this.bridge = new MockBridge(opts)
    this.talk.fallback = talkRelay({ whisperTo: 'Steve' })
  }

  /** Starts the services and the brain, and waits until it is connected. */
  async start(opts: SceneStart = {}): Promise<void> {
    for (const service of [this.bridge, this.llm, this.talk]) {
      await service.start()
      testEnd.register(() => service.stop())
    }
    if (opts.configured !== false) {
      this.write('config.json', {
        panel: { password: PASSWORD },
        providers: [mockProvider(this.llm)],
        activeProviderId: 'mock',
        ...opts.config?.(),
      })
      if (opts.talkModel !== false) this.talkToRelay()
      this.startConfig = fs.readFileSync(path.join(this.dir, 'config.json'), 'utf8')
    }
    this.launch = () =>
      spawnBrain({
        AIPLAYER_DATA_DIR: this.dir,
        AIPLAYER_BRIDGE_PORT: String(this.bridge.port),
        AIPLAYER_BRIDGE_TOKEN: this.bridge.token,
        AIPLAYER_LANGUAGE: opts.language ?? 'eng',
        // brain/packdata on a development machine was made from the real modpack and mustn't get into the tests:
        // unless specified, point to a directory that doesn't exist
        AIPLAYER_PACKDATA: opts.packdata ?? path.join(this.dir, 'no-packdata'),
      })
    await this.launchAgain()
  }

  /** Starts the brain on the data that is there, and waits until it is connected. */
  async launchAgain(): Promise<void> {
    this.brain = this.launch()
    this.client.setCookie('') // sessions end with the process
    await this.until('bridge connected', () => this.bridge.connectedClients === 1 && panelOrigin(this.brain.output()), 15_000)
  }

  /**
   * Puts the talk line's mock model service into this data directory's config: in tests each line must have a model of
   * its own, otherwise one script would be shared by both.
   */
  private talkToRelay(): void {
    const config = this.config()
    config.providers.push({ id: 'talk', label: 'talk', kind: 'anthropic-messages', baseUrl: this.talk.anthropicBaseUrl, apiKey: 'k', models: [{ id: 't', name: 'talk-e2e', label: '' }] })
    this.write('config.json', { ...config, talkProviderId: 'talk', talkModelId: 't' })
  }

  until: Brain['until'] = (what, probe, timeoutMs) => this.brain.until(what, probe, timeoutMs)
  diag = (): string => this.brain.diag()

  /** Waits until the owner was told something that contains this text. */
  told(text: string, timeoutMs = 15_000): Promise<unknown> {
    return this.until(`the owner is told "${text}"`, () => this.bridge.commandLog.some((c) => c.command.includes(text)), timeoutMs).catch((e) => assert.fail(`${e.message}\n--- seen by the work line ---\n${this.allSeen()}`))
  }

  /** Waits until the work line's model has been asked this many times. */
  asked(times: number): Promise<unknown> {
    return this.until(`the work line's model was asked ${times} times`, () => this.llm.requests.length === times)
  }

  /** The parameters of the first task.start. */
  async taskStart(): Promise<Record<string, unknown>> {
    return (await this.bridge.waitForRequest('task.start', () => true, 10_000).catch((e) => assert.fail(`${e.message}${this.diag()}`))).params
  }

  /** The last message the work line's model sees in the n-th request (tool results or events), as JSON text. */
  seenJson(n: number): string {
    return JSON.stringify(this.llm.requests[n]!.body.messages.at(-1))
  }

  /** The text of the last message the work line's model sees in the n-th request. */
  seen(n: number): string {
    return lastText(this.llm.requests[n]!)
  }

  allSeen(): string {
    return this.llm.requests.map((_, n) => this.seen(n)).join('\n---\n')
  }

  /** A request to the panel's API; the first one logs in. */
  async call(method: string, route: string, body?: unknown): Promise<{ status: number; json: any; text: string }> {
    if (!this.client.cookie()) await this.client.login()
    return this.client.call(method, `/api${route}`, body)
  }

  /** As call, and anything but 200 fails; returns what was answered. */
  async ok(method: string, route: string, body?: unknown): Promise<any> {
    const res = await this.call(method, route, body)
    assert.equal(res.status, 200, `${method} ${route} → ${res.status} ${res.text}${this.diag()}`)
    return res.json
  }

  /** The texts of the activity log, as the panel shows them. */
  async logged(): Promise<string[]> {
    return ((await this.ok('GET', '/log')).entries as { text: string }[]).map((e) => e.text)
  }

  /** Waits until the activity log has such an entry, and returns the log's texts. */
  untilLogged(entry: RegExp | string): Promise<string[]> {
    const is = (text: string) => (typeof entry === 'string' ? text === entry : entry.test(text))
    return this.until(`an entry ${entry} in the log`, async () => {
      const all = await this.logged()
      return all.some(is) && all
    })
  }

  /** GET with the session, for what isn't JSON. */
  fetch(route: string): Promise<Response> {
    return fetch(`${panelOrigin(this.brain.output())}/api${route}`, { headers: { cookie: this.client.cookie() } })
  }

  config(): any {
    return this.read('config.json')
  }

  read(file: string): any {
    return JSON.parse(fs.readFileSync(path.join(this.dir, file), 'utf8'))
  }

  write(file: string, data: unknown): void {
    fs.writeFileSync(path.join(this.dir, file), JSON.stringify(data), { mode: 0o600 })
  }

  /** Stops the brain as systemd does; it has to end normally. */
  async stop(): Promise<void> {
    this.brain.child.kill('SIGTERM')
    assert.equal(await this.brain.exited, 0, this.diag())
  }
}

/** The text of the last message a model is shown, in the Anthropic wire format. */
export function lastText(req: { body: any }): string {
  const last = req.body.messages.at(-1)
  return (last.content as { type: string; text?: string; content?: unknown }[]).map((b) => (typeof b.text === 'string' ? b.text : typeof b.content === 'string' ? b.content : JSON.stringify(b.content))).join('\n')
}
