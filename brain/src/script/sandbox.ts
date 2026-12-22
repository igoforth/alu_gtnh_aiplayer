// Runs JavaScript programs the model wrote in a sandboxed child process. The programs are pure computation: drawing
// blueprints, reading image pixels, querying local packdata, arithmetic.
// They can't affect the game world, and can't get at the brain's data (config, API keys, memory).
//
// There are three layers of restriction (the real boundaries, and what isn't guaranteed, are in docs/SCRIPTS.md; read
// it before changing anything here):
//   1. A separate child process with Node's permission model: it can read only this directory (runner and prelude),
//      the image directory and the local packdata directory; it can't write any file, start child processes or
//      workers, or load native modules. Its environment is empty.
//   2. Inside the child process the program runs in a brand-new vm context: without process, require, import, fetch
//      and timers, and without eval / new Function (--disallow-code-generation-from-strings).
//   3. Resources: a time limit (vm's own timeout, plus a hard kill from this side), a JS heap limit
//      (--max-old-space-size), a resident memory limit (watched here through /proc, only on Linux), and an output
//      size limit in bytes.
//
// This layer only sees to it that the program runs to its end and that what it hands over comes back unchanged. The
// drafts handed over are untrusted JSON, checked by design/draft.ts.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { BlockColor } from '../packdata/index.ts'
import { errorText } from '../util.ts'

export interface SandboxLimits {
  /** How long the program may run at most. */
  timeoutMs: number
  /** JS heap limit (MiB). */
  heapMb: number
  /**
   * Resident memory limit of the child process (MiB): large arrays aren't in the JS heap, and this is what covers
   * them. Only effective on Linux.
   */
  rssMb: number
  /** Limit on the child process's standard output (bytes): drafts come back this way. */
  outputBytes: number
  /** How many characters of log are kept in total. */
  logChars: number
}

export const DEFAULT_SANDBOX_LIMITS: SandboxLimits = {
  timeoutMs: 10_000,
  heapMb: 256,
  rssMb: 512,
  outputBytes: 16 * 1024 * 1024,
  logChars: 4000,
}

/**
 * The limits of blueprint(), save() and resize() in the program: it is told about them so it doesn't compute in vain;
 * the real check is design/draft.ts.
 */
export interface ProgramLimits {
  maxSide: number
  maxCells: number
  maxKinds: number
  maxDrafts: number
  maxPixels: number
  /**
   * How many characters of the program's return value are handed back at most (for longer ones only the beginning,
   * with the original length stated in the result).
   */
  valueChars: number
}

export interface SandboxInput {
  /** The program's source: the body of an async function. */
  code: string
  /** The block color table. */
  palette: readonly BlockColor[]
  /** The images the program can read, and the directory they are in (one <name>.rgba per image). */
  images: readonly { name: string; width: number; height: number }[]
  imagesDir: string
  /** The local packdata the program can query: name → file. */
  data: Readonly<Record<string, string>>
  /** Optional host-side lazy readers for datasets backed by SQLite rather than flat JSONL files. */
  remoteData?: Readonly<Record<string, () => string | undefined>>
  program: ProgramLimits
}

export interface ProgramError {
  name: string
  message: string
  line?: number
  column?: number
  /** For syntax errors: the offending source line and the ^ marker below it. */
  source?: string
  /** For runtime errors: the program's own call stack (innermost first). */
  frames?: string[]
}

/** One tool call by the program, and its result. */
export interface ProgramCall {
  id: number
  name: string
  input: unknown
}

export interface ProgramCallResult {
  ok: boolean
  /** The text the model would see. */
  text: string
  /** The same result as data (some tools have none). */
  data?: unknown
}

/** What this side can do while the program runs. */
export interface SandboxHooks {
  /**
   * The program called a tool: run it and give the result back. Without this hook the program can't call tools. Time
   * spent waiting for the result doesn't count toward the program's computing limit.
   */
  onCall?(call: ProgramCall): Promise<ProgramCallResult>
  /**
   * The program wants to wait ms milliseconds (wait, setTimeout): answers ok when done, or the reason when it isn't
   * allowed (longer than the time left, or stopped). Like waiting for a tool result, this doesn't count toward the
   * computing limit.
   * Without this hook the program can't wait (run_program programs run within a turn of the model).
   */
  onWait?(ms: number): Promise<{ ok: boolean; text: string }>
  /** The program logged a line. */
  onLog?(text: string): void
  /** The program's log is full (logChars): nothing logged after this is kept. Reported only once. */
  onLogFull?(): void
  /** Stops the program midway (canceled by the owner, or total duration reached). */
  signal?: AbortSignal
}

export type SandboxOutcome = {
  /** The lines the program logged (including those up to the moment it was killed). */
  logs: string[]
  /** How many log entries over the limit weren't kept (or only their beginning was). */
  logDropped: number
  durationMs: number
} & (
  /**
   * valueLength: how long the program's return value originally was; present only when it is longer than the value
   * handed back (it was cut).
   */
  | { status: 'ok'; value?: string; valueLength?: number; drafts: unknown[] }
  | { status: 'error'; error: ProgramError }
  /**
   * timeout: it computed too long; memory: it used too much memory; output: too much output; stopped: it was stopped
   * from this side; crashed: the child process died by itself (detail is the last thing it said).
   */
  | { status: 'timeout' | 'memory' | 'output' | 'stopped' | 'crashed'; detail?: string }
)

const SCRIPT_DIR = import.meta.dirname
/** How much of the program's error message is kept at most. */
const PROGRAM_ERROR_MESSAGE_CHARS = 1000
const RUNNER = path.join(SCRIPT_DIR, 'runner.mjs')
/** When vm's own timeout doesn't stop it (say, it is stuck wrapping up), this side kills it after this long. */
const KILL_GRACE_MS = 1500
const RSS_POLL_MS = 25
const PAGE_BYTES = 4096

/**
 * How much resident memory the child process uses now; undefined when it can't be read (not Linux, or the process has
 * just gone).
 */
function residentBytes(pid: number): number | undefined {
  try {
    const pages = Number(fs.readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ')[1])
    return Number.isFinite(pages) ? pages * PAGE_BYTES : undefined
  } catch {
    return undefined
  }
}

function realDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true })
  return fs.realpathSync(dir)
}

/**
 * How the sandbox child process is started: Node's arguments (without the entry file) and the process's environment.
 * It may only read the paths in readable (real paths are needed, since the permission model compares real paths) and
 * has no other permission at all; the environment is empty, and nothing of the parent's (proxy settings, any keys
 * there may be) is passed on.
 */
export function sandboxSpawn(readable: readonly string[], heapMb: number): { args: string[]; options: { cwd: string; env: Record<string, string>; windowsHide: true } } {
  return {
    args: [
      '--permission',
      ...readable.map((p) => `--allow-fs-read=${p}`),
      '--disallow-code-generation-from-strings',
      // Lets the runner take over import() itself (see runner.mjs); this flag prints an "experimental feature"
      // warning, which isn't wanted
      '--experimental-vm-modules',
      '--no-warnings',
      `--max-old-space-size=${heapMb}`,
    ],
    options: { cwd: SCRIPT_DIR, env: {}, windowsHide: true },
  }
}

/**
 * Runs a program. Whatever the program does (an endless loop, eating memory, logging wildly, crashing itself), this
 * function returns soon after the time limit and doesn't throw.
 */
export function runProgram(input: SandboxInput, limits: SandboxLimits = DEFAULT_SANDBOX_LIMITS, hooks: SandboxHooks = {}): Promise<SandboxOutcome> {
  const started = Date.now()
  // The permission model compares real paths
  const imagesDir = realDir(input.imagesDir)
  const data: Record<string, string> = {}
  for (const [key, file] of Object.entries(input.data)) {
    try {
      data[key] = fs.realpathSync(file)
    } catch {
      /* The file is missing: this data counts as absent */
    }
  }
  const remoteData = input.remoteData ?? {}
  const remoteDataKeys = Object.keys(remoteData).filter((k) => !(k in data))
  const readable = [...new Set([fs.realpathSync(SCRIPT_DIR), imagesDir, ...Object.values(data)])]
  const how = sandboxSpawn(readable, limits.heapMb)
  const request = JSON.stringify({
    code: input.code,
    palette: input.palette,
    images: input.images,
    imagesDir,
    data,
    remoteDataKeys,
    limits: { ...input.program, timeoutMs: limits.timeoutMs, logChars: limits.logChars, tools: hooks.onCall !== undefined, waits: hooks.onWait !== undefined },
  })

  return new Promise((resolve) => {
    const logs: string[] = []
    let logDropped = 0
    let done: Record<string, unknown> | undefined
    let killedFor: 'timeout' | 'memory' | 'output' | 'stopped' | undefined
    let received = 0
    let pending = ''
    let stderr = ''
    let settled = false

    const child = spawn(process.execPath, [...how.args, RUNNER], { ...how.options, stdio: ['pipe', 'pipe', 'pipe'] })
    const kill = (why: 'timeout' | 'memory' | 'output' | 'stopped'): void => {
      killedFor ??= why
      child.kill('SIGKILL')
    }
    // The time limit is on how long the program itself computes. The clock stops while it waits for a tool result:
    // waiting for a task to finish may take minutes
    let computeLeft = limits.timeoutMs + KILL_GRACE_MS
    let armedAt = Date.now()
    let timer: NodeJS.Timeout | undefined = setTimeout(() => kill('timeout'), computeLeft)
    let waitingCalls = 0
    const pauseClock = (): void => {
      if (timer === undefined) return
      clearTimeout(timer)
      timer = undefined
      computeLeft -= Date.now() - armedAt
    }
    const resumeClock = (): void => {
      if (timer !== undefined || settled) return
      armedAt = Date.now()
      timer = setTimeout(() => kill('timeout'), Math.max(1, computeLeft))
    }
    const onAbort = (): void => kill('stopped')
    if (hooks.signal?.aborted) onAbort()
    else hooks.signal?.addEventListener('abort', onAbort, { once: true })
    const watchdog = setInterval(() => {
      const rss = child.pid === undefined ? undefined : residentBytes(child.pid)
      if (rss !== undefined && rss > limits.rssMb * 1024 * 1024) kill('memory')
    }, RSS_POLL_MS)

    const finish = (outcome: SandboxOutcome): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(watchdog)
      hooks.signal?.removeEventListener('abort', onAbort)
      resolve(outcome)
    }
    const base = () => ({ logs, logDropped, durationMs: Date.now() - started })

    const onLine = (line: string): void => {
      let message: unknown
      try {
        message = JSON.parse(line)
      } catch {
        return
      }
      if (message === null || typeof message !== 'object') return
      const m = message as Record<string, unknown>
      if (m.t === 'log' && typeof m.text === 'string') {
        logs.push(m.text)
        hooks.onLog?.(m.text)
      } else if (m.t === 'logFull') {
        hooks.onLogFull?.()
      } else if (m.t === 'done') {
        done = m
      } else if (m.t === 'data' && typeof m.key === 'string') {
        const reader = remoteData[m.key]
        let reply: { t: 'dataResult'; ok: true; text: string } | { t: 'dataResult'; ok: false; error: string }
        if (!reader) {
          reply = { t: 'dataResult', ok: false, error: `the ${m.key} data is not loaded on this brain; data.available() says what is` }
        } else {
          try {
            const text = reader()
            reply = text === undefined
              ? { t: 'dataResult', ok: false, error: `the ${m.key} data is not loaded on this brain; data.available() says what is` }
              : { t: 'dataResult', ok: true, text }
          } catch {
            reply = { t: 'dataResult', ok: false, error: 'the sandbox could not do that' }
          }
        }
        if (!settled && !child.stdin.destroyed) child.stdin.write(`${JSON.stringify(reply)}\n`)
      } else if (m.t === 'wait' && typeof m.id === 'number' && typeof m.ms === 'number') {
        // The program wants to wait a while: as with a tool result, the clock stops, and when it is over the result
        // is written to its standard input
        const id = m.id
        if (waitingCalls++ === 0) pauseClock()
        const run = hooks.onWait ? hooks.onWait(Math.max(0, m.ms)) : Promise.resolve({ ok: false, text: 'this program cannot wait' })
        void run
          .catch((e: unknown) => ({ ok: false, text: `the wait could not be done: ${errorText(e)}` }))
          .then((result) => {
            if (--waitingCalls === 0) resumeClock()
            if (settled || child.stdin.destroyed) return
            child.stdin.write(`${JSON.stringify({ t: 'result', id, ok: result.ok, text: result.text })}\n`)
          })
      } else if (m.t === 'call' && typeof m.id === 'number' && typeof m.name === 'string') {
        // The program called a tool: the clock stops, and once the tool has run the result is written to its standard
        // input and the clock goes on
        const call: ProgramCall = { id: m.id, name: m.name, input: m.input }
        if (waitingCalls++ === 0) pauseClock()
        const run = hooks.onCall ? hooks.onCall(call) : Promise.resolve<ProgramCallResult>({ ok: false, text: 'this program cannot call tools' })
        void run
          .catch((e: unknown): ProgramCallResult => ({ ok: false, text: `the tool could not be run: ${errorText(e)}` }))
          .then((result) => {
            if (--waitingCalls === 0) resumeClock()
            if (settled || child.stdin.destroyed) return
            child.stdin.write(`${JSON.stringify({ t: 'result', id: call.id, ok: result.ok, text: result.text, ...(result.data !== undefined ? { data: result.data } : {}) })}\n`)
          })
      }
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      received += chunk.length
      if (received > limits.outputBytes) {
        kill('output')
        return
      }
      pending += chunk
      let cut: number
      while ((cut = pending.indexOf('\n')) !== -1) {
        onLine(pending.slice(0, cut))
        pending = pending.slice(cut + 1)
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 8000) stderr += chunk
    })
    // If the child process can't start, or died first and broke the pipe, this process must not go down with it
    child.stdin.on('error', () => {})
    child.on('error', (e) => finish({ ...base(), status: 'crashed', detail: `the sandbox process could not be started: ${e.message}` }))
    child.on('close', (_code, signal) => {
      if (typeof done?.logDropped === 'number') logDropped = done.logDropped
      if (killedFor !== undefined) return finish({ ...base(), status: killedFor })
      if (done?.ok === true) {
        return finish({
          ...base(),
          status: 'ok',
          ...(typeof done.value === 'string' ? { value: done.value } : {}),
          ...(typeof done.value === 'string' && typeof done.valueLength === 'number' && done.valueLength > done.value.length ? { valueLength: done.valueLength } : {}),
          drafts: Array.isArray(done.drafts) ? done.drafts : [],
        })
      }
      if (done?.timedOut === true) return finish({ ...base(), status: 'timeout' })
      if (done !== undefined) return finish({ ...base(), status: 'error', error: programError(done.error) })
      // Gone before it could hand over a result: V8 aborts the process itself when the heap overflows
      if (/heap out of memory|Allocation failed/i.test(stderr)) return finish({ ...base(), status: 'memory' })
      const last = stderr.trim().split('\n').filter((l) => l.trim().length > 0).slice(-3).join(' / ')
      finish({ ...base(), status: 'crashed', detail: `the sandbox process ended${signal ? ` (${signal})` : ''} without a result${last ? `: ${last.slice(0, 300)}` : ''}` })
    })
    // The first line is the request; the pipe stays open, and results go back through it when the program calls tools
    child.stdin.write(`${request}\n`)
    child.on('close', () => child.stdin.destroy())
  })
}

function programError(raw: unknown): ProgramError {
  const r = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const message = typeof r.message === 'string' ? r.message : 'unknown error'
  const error: ProgramError = {
    name: typeof r.name === 'string' ? r.name.slice(0, 80) : 'Error',
    // When the error message is too long keep only its beginning, stating how much was kept
    message: message.length > PROGRAM_ERROR_MESSAGE_CHARS ? `${message.slice(0, PROGRAM_ERROR_MESSAGE_CHARS)}… [only the first ${PROGRAM_ERROR_MESSAGE_CHARS} of the ${message.length} characters of this message are kept]` : message,
  }
  if (typeof r.line === 'number') error.line = r.line
  if (typeof r.column === 'number') error.column = r.column
  if (typeof r.source === 'string') error.source = r.source.length > 400 ? `${r.source.slice(0, 400)}… [the rest of this source line is not shown]` : r.source
  if (Array.isArray(r.frames)) error.frames = r.frames.filter((f): f is string => typeof f === 'string').slice(0, 6).map((f) => f.slice(0, 200))
  return error
}
