// Entry point of the sandbox child process. sandbox.ts starts it with restrictive options (--permission allows
// reading only a few directories, no writing and no starting processes; --disallow-code-generation-from-strings; a
// limited heap size) and gives it a JSON request on standard input. It runs the program the model wrote in a
// brand-new vm context and writes the results to standard output, one JSON value per line. Where the boundaries are
// and what is and isn't guaranteed is in docs/SCRIPTS.md.
//
// This is a plain JavaScript ES module: there are no types for TypeScript to strip, so it starts fast; and ES modules
// are always strict, so the stack has no sloppy-mode function that Error.prepareStackTrace could get at.

import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

/**
 * Reads a line from standard input (blocking). The first line is the request; once the program has called a tool,
 * every later line is a tool result.
 * Returns null when the other end has closed. It reads the file descriptor directly: this process has nothing else to
 * do but wait for this line.
 */
let stdinRest = Buffer.alloc(0)
const stdinChunk = Buffer.allocUnsafe(1 << 16)
const napArray = new Int32Array(new SharedArrayBuffer(4))
function readLine() {
  for (;;) {
    const end = stdinRest.indexOf(10)
    if (end !== -1) {
      const line = stdinRest.toString('utf8', 0, end)
      stdinRest = stdinRest.subarray(end + 1)
      return line
    }
    let got
    try {
      got = fs.readSync(0, stdinChunk, 0, stdinChunk.length, null)
    } catch (e) {
      if (e?.code === 'EAGAIN') {
        Atomics.wait(napArray, 0, 0, 5) // the pipe is non-blocking: pause a moment and read again
        continue
      }
      if (e?.code === 'EOF') return null
      throw e
    }
    if (got === 0) return stdinRest.length > 0 ? stdinRest.toString('utf8') : null
    stdinRest = Buffer.concat([stdinRest, stdinChunk.subarray(0, got)])
  }
}

const request = JSON.parse(readLine() ?? 'null')
const preludeSource = fs.readFileSync(path.join(import.meta.dirname, 'prelude.js'), 'utf8')

/**
 * Writes a line to standard output. It writes to the file descriptor directly: synchronously and without
 * process.stdout, so nothing is lost even if the process exits right after.
 */
function send(message) {
  const bytes = Buffer.from(`${JSON.stringify(message)}\n`)
  let written = 0
  while (written < bytes.length) {
    try {
      written += fs.writeSync(1, bytes, written)
    } catch (e) {
      if (e?.code !== 'EAGAIN') throw e // the pipe is full: write again once the other end has read
    }
  }
}

// ── First tighten the host side: even if the program somehow gets at this process's own globals, the ways to reach
// the network or load more modules are gone ──
// (This isn't a hard guarantee: Node 24's permission model doesn't cover the network. See "What isn't guaranteed" in
// docs/SCRIPTS.md.)
for (const name of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest', 'Request', 'Response', 'Headers', 'BroadcastChannel', 'MessageChannel', 'MessagePort', 'Worker', 'navigator']) {
  try {
    delete globalThis[name]
  } catch {
    /* What can't be deleted stays */
  }
}
// Also remove those on process that can load modules, signal other processes, make other Node processes open a debug
// port (_debugProcess), or replace the process image.
for (const name of ['binding', '_linkedBinding', 'dlopen', 'getBuiltinModule', 'kill', '_kill', '_debugProcess', '_debugEnd', 'execve', 'loadEnvFile', 'chdir', 'abort']) {
  try {
    Object.defineProperty(process, name, { value: undefined, writable: false, configurable: false })
  } catch {
    /* Same as above */
  }
}

// ── The only channel between program and host: op and arg are both strings, and so is the answer ("V…" success, "E…"
// failure) ──

const images = new Map(request.images.map((i) => [i.name, i]))
const dataFiles = new Map(Object.entries(request.data))
const remoteDataKeys = new Set(Array.isArray(request.remoteDataKeys) ? request.remoteDataKeys.filter((k) => typeof k === 'string' && !dataFiles.has(k)) : [])
const bufferedLines = []
const nextLine = () => (bufferedLines.length > 0 ? bufferedLines.shift() : readLine())
let logged = 0
let logDropped = 0
/**
 * Tells the other end the first time the log has no more room (only once): a routine runs for long, and a model
 * checking progress midway has to know that later log lines weren't kept.
 */
function logOverflowed() {
  if (logDropped++ === 0) send({ t: 'logFull' })
}

/**
 * Asks the brain for something and waits for the answer on the spot (the program stands still meanwhile). Tool
 * results that arrive first are put aside for the loop below.
 */
function ask(message) {
  send(message)
  for (;;) {
    const line = readLine()
    if (line === null) return 'Ethe sandbox could not do that'
    let reply
    try {
      reply = JSON.parse(line)
    } catch {
      continue
    }
    if (reply?.t === 'answer') return reply.ok === true ? `V${String(reply.text ?? '')}` : `E${String(reply.error ?? 'the sandbox could not do that')}`
    bufferedLines.push(line)
  }
}

function hostCall(op, arg) {
  try {
    if (op === 'log') {
      const text = String(arg)
      const room = request.limits.logChars - logged
      if (room <= 0) {
        logOverflowed()
        return 'V'
      }
      const kept = text.length > room ? text.slice(0, room) : text
      logged += kept.length + 1
      send({ t: 'log', text: kept })
      if (kept.length < text.length) logOverflowed()
      return 'V'
    }
    if (op === 'image') {
      const info = images.get(arg)
      if (!info) return `Ethere is no image named ${JSON.stringify(arg)}; images() lists the ones there are`
      const raw = fs.readFileSync(path.join(request.imagesDir, `${info.name}.rgba`))
      const width = raw.readUInt32BE(4)
      const height = raw.readUInt32BE(8)
      if (raw.toString('latin1', 0, 4) !== 'RGBA' || raw.length !== 12 + width * height * 4) return 'Ethat image cannot be read'
      return `V${width},${height};${raw.toString('latin1', 12)}`
    }
    if (op === 'call') {
      // Calling a tool: hand the request to the brain as it is (it does the validation, execution and logging); the
      // result comes back later on standard input
      if (request.limits.tools !== true) return 'Ethis program cannot call tools'
      const call = JSON.parse(arg)
      send({ t: 'call', id: call.id, name: String(call.name), input: call.input })
      return 'V'
    }
    if (op === 'wait') {
      // Waiting a while: the brain does the timing, and when it is over (or refused) the result comes back on
      // standard input, like a tool result
      if (request.limits.waits !== true) return 'Ethis program cannot wait'
      const w = JSON.parse(arg)
      send({ t: 'wait', id: Number(w.id), ms: Number(w.ms) })
      return 'V'
    }
    if (op === 'data') {
      const file = dataFiles.get(arg)
      if (file) return `V${fs.readFileSync(file, 'utf8')}`
      if (remoteDataKeys.has(arg)) return ask({ t: 'data', key: arg })
      return `Ethe ${arg} data is not loaded on this brain; data.available() says what is`
    }
    if (op === 'store') {
      if (request.limits.store !== true) return 'Enothing can be kept between programs on this brain'
      const s = JSON.parse(arg)
      return ask({ t: 'store', op: String(s.op), ...(typeof s.key === 'string' ? { key: s.key } : {}), ...(typeof s.value === 'string' ? { value: s.value } : {}) })
    }
    return 'Eno such operation'
  } catch {
    return 'Ethe sandbox could not do that'
  }
}

// ── A brand-new context: only the built-in objects of the JavaScript language itself, without process, require,
// fetch or timers ──

const context = vm.createContext(vm.constants.DONT_CONTEXTIFY, {
  name: 'program',
  codeGeneration: { strings: false, wasm: false },
  // awaits in the program run to completion within the same evaluation and count toward the time limit together
  microtaskMode: 'afterEvaluate',
})
vm.runInContext('delete globalThis.console; delete globalThis.WebAssembly; delete globalThis.SharedArrayBuffer; delete globalThis.Atomics', context)

const finishName = `__finish_${Math.random().toString(36).slice(2)}`
const boot = vm.runInContext(preludeSource, context, { filename: 'prelude.js' })
const collect = boot(
  hostCall,
  JSON.stringify({
    limits: request.limits,
    palette: request.palette,
    images: request.images,
    data: [...dataFiles.keys(), ...remoteDataKeys],
    finishName,
  }),
)

/** Line and column in the program itself within an error message (program.js:line:column). */
function position(stack) {
  const m = /program\.js:(\d+)(?::(\d+))?/.exec(stack)
  return m ? { line: Number(m[1]), ...(m[2] ? { column: Number(m[2]) } : {}) } : {}
}

function finishWith(message) {
  if (logDropped > 0) message.logDropped = logDropped
  send({ t: 'done', ...message })
  process.exit(0)
}

let script
try {
  // The program is the body of an async function: it can return a value and it can await. The wrapping line takes no
  // line number (lineOffset).
  script = new vm.Script(`${finishName}((async () => {"use strict";\n${request.code}\n})())`, {
    filename: 'program.js',
    lineOffset: -1,
    // import() has nowhere to go. Throw a string: without this callback Node would reject that promise with an Error
    // object from the host side, which amounts to handing a host object into the context. (The option only takes
    // effect with --experimental-vm-modules, which sandbox.ts passes.)
    importModuleDynamically: () => {
      throw 'import is not available in programs'
    },
  })
} catch (e) {
  // Syntax error: V8's message starts with "program.js:line", followed by two lines with that source line and the ^
  // marker
  const stack = String(e?.stack ?? e)
  const lines = stack.split('\n')
  const marked = /^\s*\^+\s*$/.test(lines[2] ?? '') ? `${lines[1]}\n${lines[2]}` : undefined
  finishWith({ ok: false, error: { name: String(e?.name ?? 'SyntaxError'), message: String(e?.message ?? e), ...position(stack), ...(marked ? { source: marked } : {}) } })
}

// The time limit is on how long the program itself computes: while waiting for a tool result the process stands
// still, which doesn't count
let computeLeft = request.limits.timeoutMs
/** Evaluates in the context (also resuming its queued awaits), under the same time limit. */
function evaluate(run) {
  const started = Date.now()
  try {
    if (computeLeft <= 0) throw Object.assign(new Error('out of time'), { code: 'ERR_SCRIPT_EXECUTION_TIMEOUT' })
    run({ timeout: Math.max(1, computeLeft) })
    computeLeft -= Date.now() - started
  } catch (e) {
    if (e?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') finishWith({ ok: false, timedOut: true })
    // The wrapping line itself throws nothing else, and what the program throws goes into the promise. Getting here
    // is unexpected
    finishWith({ ok: false, error: { name: 'Error', message: 'the program could not be run' } })
  }
}
// From here on, untrusted code runs in the context. Values it throws or rejects with are never looked at or printed
// (printing reads the object, which amounts to running code for it on the host side): when something unexpected
// happens, only "can't run" is reported.
process.on('unhandledRejection', () => {})
process.on('uncaughtException', () => finishWith({ ok: false, error: { name: 'Error', message: 'the program could not be run' } }))

evaluate((options) => script.runInContext(context, options))

let outcome
try {
  outcome = JSON.parse(collect())
  // Waiting for tool results: read a line, deliver it into the context and let it run on, until the program ends or
  // waits for nothing more
  while (outcome.state === 'pending' && outcome.waiting > 0) {
    const line = nextLine()
    if (line === null) finishWith({ ok: false, error: { name: 'Error', message: 'the program was stopped while it waited for a tool' } })
    let message
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    if (message?.t !== 'result') continue
    collect(JSON.stringify({ id: message.id, ok: message.ok === true, text: String(message.text ?? ''), data: message.data }))
    evaluate((options) => vm.runInContext('0', context, options))
    outcome = JSON.parse(collect())
  }
  // Not finished: it can only be waiting for import(), whose rejection takes a turn of the host's event loop to
  // arrive. Wait a few turns, letting the context run on in each.
  for (let i = 0; i < 50 && outcome.state === 'pending'; i++) {
    await new Promise((resolve) => setImmediate(resolve))
    evaluate((options) => vm.runInContext('0', context, options))
    outcome = JSON.parse(collect())
  }
} catch {
  finishWith({ ok: false, error: { name: 'Error', message: 'the program could not be run' } })
}
const codeLines = request.code.split('\n').length
if (outcome.state === 'done') {
  finishWith({ ok: true, ...(outcome.calling > 0 ? { unawaited: outcome.calling } : {}), ...(outcome.value !== undefined ? { value: outcome.value } : {}), ...(typeof outcome.valueLength === 'number' ? { valueLength: outcome.valueLength } : {}), drafts: outcome.drafts })
} else if (outcome.state === 'failed') {
  const { name, message, stack } = outcome.error
  // Keep only the program's own frames of the stack
  const frames = String(stack)
    .split('\n')
    // The outermost frame is the line wrapping the program (its line number is outside the program), so it doesn't
    // count
    .filter((l) => Number(/program\.js:(\d+)/.exec(l)?.[1] ?? Infinity) <= codeLines)
    .map((l) => l.trim().replace(/\(?program\.js:(\d+):(\d+)\)?/, 'line $1, column $2').replace(/^at (async )?/, 'at '))
    .slice(0, 6)
  finishWith({ ok: false, ...(outcome.calling > 0 ? { unawaited: outcome.calling } : {}), error: { name: String(name), message: String(message), ...position(String(stack)), ...(frames.length > 0 ? { frames } : {}) } })
} else {
  finishWith({ ok: false, error: { name: 'Error', message: 'the program never finished: it awaits a promise that nothing resolves' } })
}
