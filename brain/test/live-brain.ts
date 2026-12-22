// Shared by the scripts that work against the test server (live-testserver.ts, live-wear.ts): where the test server's
// bridge is, waiting for something to happen, sending rcon commands,
// starting a real brain process (with a temporary data directory and a panel port assigned by the system) and logging
// in to its panel, and reading from model requests what it saw last.
// None of this is part of npm test: it needs the real game server. Only the test server is connected to: production's
// ports are hard-coded in ports.ts and always refused.

import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import type { MockReply, RecordedLlmRequest } from './mock-llm.ts'
import { RESERVED_PORTS } from './ports.ts'

export const BRAIN_ROOT = path.resolve(import.meta.dirname, '..')
export const REPO_ROOT = path.resolve(BRAIN_ROOT, '..')

/**
 * From the environment variable, or the line of the same name in tools/local.env (another checkout or git worktree
 * has a test server of its own, see tools/testserver).
 */
function localSetting(key: string): string | undefined {
  let value = process.env[key]
  if (!value) {
    try {
      const line = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'local.env'), 'utf8').split('\n').find((l) => l.startsWith(`${key}=`))
      value = line?.slice(line.indexOf('=') + 1).trim().replace(/^"|"$/g, '')
    } catch {
      // No local.env: use the default
    }
  }
  return value || undefined
}

/** The test server's bridge port: AIPLAYER_TEST_BRIDGE_PORT (see localSetting), otherwise 25591. */
function testserverBridgePort(): number {
  const value = localSetting('AIPLAYER_TEST_BRIDGE_PORT')
  const port = Number(value || 25591)
  if (!Number.isInteger(port) || (RESERVED_PORTS.includes(port) && port !== 25591)) throw new Error(`Not the test server's bridge port: ${String(value)}`)
  return port
}

export const TESTSERVER_BRIDGE_PORT = testserverBridgePort()
export const TOKEN_FILE = path.join(REPO_ROOT, 'testserver', 'config', 'aiplayer', 'bridge-token.txt')

/** Destructive fixtures require this checkout's own loopback-only instance, not the shared test server defaults. */
export function assertPrivateTestserver(): void {
  const ts = path.join(REPO_ROOT, 'testserver')
  if (fs.realpathSync(ts) !== ts) throw new Error('testserver must belong to this checkout')
  const props = new Map(fs.readFileSync(path.join(ts, 'server.properties'), 'utf8').split(/\r?\n/).map(l => l.split('=', 2) as [string,string]))
  const mod = JSON.parse(fs.readFileSync(path.join(ts, 'config/aiplayer/aiplayer.json'), 'utf8'))
  if (props.get('server-ip') !== '127.0.0.1' || mod.bridgeHost !== '127.0.0.1') throw new Error('testserver must bind game, RCON and bridge to loopback')
  for (const [key, configured] of [['GAME', props.get('server-port')], ['RCON', props.get('rcon.port')], ['BRIDGE', mod.bridgePort]] as const) {
    const port = Number(localSetting(`AIPLAYER_TEST_${key}_PORT`))
    if (!Number.isInteger(port) || port < 1 || RESERVED_PORTS.includes(port) || port !== Number(configured)) throw new Error(`configure a dedicated testserver ${key} port first`)
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
export const stamp = () => new Date().toTimeString().slice(0, 8)
export const say = (line: string) => console.log(`${stamp()} ${line}`)

export async function until<T>(what: string, probe: () => T | undefined | false | null | Promise<T | undefined | false | null>, timeoutMs: number, intervalMs = 150): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`Waited ${Math.round(timeoutMs / 1000)} s in vain for: ${what}`)
    await sleep(intervalMs)
  }
}

export function run(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, cwd: REPO_ROOT }, (err, stdout, stderr) => {
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: `${stdout}${stderr}`.trim() })
    })
  })
}

/**
 * tools/testserver rcon: it reads the port of this checkout's test server from tools/local.env itself. Each command
 * starts a process, so don't send several at the same time.
 */
export const rcon = (command: string) => run(path.join(REPO_ROOT, 'tools', 'testserver'), ['rcon', command], 15_000)

/**
 * One rcon connection that stays open and sends commands one after another: for setting up a scene, which takes
 * hundreds of setblock commands. With several rcon connections open at once the server drops some and mixes up
 * answers
 * (measured with 24 at once: two were "connection closed", and other answers contained someone else's). The port is
 * AIPLAYER_TEST_RCON_PORT (25576 by default), the password is in testserver/.rcon-password.
 */
export async function openRcon(): Promise<{ send(command: string): Promise<string>; close(): void }> {
  const port = Number(localSetting('AIPLAYER_TEST_RCON_PORT') ?? 25576)
  if (!Number.isInteger(port) || (RESERVED_PORTS.includes(port) && port !== 25576)) throw new Error(`Not the test server's rcon port: ${port}`)
  const password = fs.readFileSync(path.join(REPO_ROOT, 'testserver', '.rcon-password'), 'utf8').trim()
  const socket = net.createConnection({ host: '127.0.0.1', port })
  await new Promise<void>((resolve, reject) => socket.once('connect', resolve).once('error', reject))
  let buffer = Buffer.alloc(0)
  const waiting: ((body: string) => void)[] = []
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readInt32LE(0)) {
      const length = buffer.readInt32LE(0)
      const body = buffer.subarray(12, 4 + length - 2).toString('utf8')
      buffer = buffer.subarray(4 + length)
      waiting.shift()?.(body)
    }
  })
  let id = 0
  let chain = Promise.resolve('')
  const packet = (kind: number, body: string): Promise<string> => {
    const payload = Buffer.from(body, 'utf8')
    const out = Buffer.alloc(14 + payload.length)
    out.writeInt32LE(10 + payload.length, 0)
    out.writeInt32LE(++id, 4)
    out.writeInt32LE(kind, 8)
    payload.copy(out, 12)
    return new Promise<string>((resolve) => {
      waiting.push(resolve)
      socket.write(out)
    })
  }
  await packet(3, password)
  return {
    send: (command) => (chain = chain.then(() => packet(2, command))),
    close: () => socket.end(),
  }
}

// ── Mock model: takes "what the model was shown last" from a request, in both wire formats ──

export function lastTurnText(req: RecordedLlmRequest): string {
  const messages: any[] = Array.isArray(req.body?.messages) ? req.body.messages : []
  if (req.api === 'openai') {
    const tail: string[] = []
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.role !== 'tool' && m.role !== 'user') break
      tail.unshift(typeof m.content === 'string' ? m.content : '')
    }
    return tail.join('\n')
  }
  const last = messages[messages.length - 1]
  const blocks: any[] = Array.isArray(last?.content) ? last.content : []
  return blocks.map((b) => (b.type === 'text' ? b.text : b.type === 'tool_result' ? String(b.content) : '')).join('\n')
}

export type Step = MockReply | ((text: string, req: RecordedLlmRequest) => MockReply)

// ── The brain process ──

export interface Brain {
  child: ChildProcess
  output: () => string
  exited: Promise<number | null>
  origin: string
  call: (method: string, route: string, body?: unknown) => Promise<any>
}

/** Without panelPort the system assigns one (listening only on 127.0.0.1). */
export async function startBrain(dataDir: string, password?: string, panelPort = 0): Promise<Brain> {
  const env = { ...process.env }
  delete env.NODE_USE_ENV_PROXY
  const child = spawn(process.execPath, ['src/main.ts'], {
    cwd: BRAIN_ROOT,
    env: {
      ...env,
      AIPLAYER_DATA_DIR: dataDir,
      AIPLAYER_PANEL_HOST: '127.0.0.1',
      AIPLAYER_PANEL_PORT: String(panelPort),
      AIPLAYER_BRIDGE_HOST: '127.0.0.1',
      AIPLAYER_BRIDGE_PORT: String(TESTSERVER_BRIDGE_PORT),
      AIPLAYER_BRIDGE_TOKEN_FILE: TOKEN_FILE,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout!.on('data', (d: Buffer) => (out += d.toString()))
  child.stderr!.on('data', (d: Buffer) => (out += d.toString()))
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))
  const origin = await until('the brain to print the panel address', () => /panel address: (http:\/\/127\.0\.0\.1:\d+)\//.exec(out)?.[1], 15_000)
  const pw = password ?? (await until('the brain to print the panel password', () => /generated the panel password: (\S+)/.exec(out)?.[1], 5000))
  let cookie = ''
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${origin}/api${route}`, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const json: any = await res.json().catch(() => undefined)
    if (!res.ok) throw new Error(`Panel ${method} ${route} → ${res.status} ${JSON.stringify(json)}`)
    const set = res.headers.getSetCookie()[0]
    if (set) cookie = set.split(';')[0]!
    return json
  }
  await call('POST', '/login', { password: pw })
  return { child, output: () => out, exited, origin, call }
}
