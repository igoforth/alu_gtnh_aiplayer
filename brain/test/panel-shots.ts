// A small tool for screenshots of the panel: starts a headless Chrome of its own (with a temporary user directory,
// speaking CDP over pipes, using no port) and clicks and takes screenshots by a list of steps.
// Used with the fake environment started by test/panel-dev.ts.
//
//   node test/panel-shots.ts --base http://127.0.0.1:28771 --out ../.shots --plan '<JSON>'
//   node test/panel-shots.ts --base … --out … --plan-file plan.json
//
// The list is an array with an object per step; the actions of a step are done in the order written:
//   size: [width, height]     changes the window size
//   scale: 2                  device pixels per CSS pixel from here on (a screenshot is that many times larger)
//   goto: "#chat"             goes to this address (one that starts with # only changes the hash, without reloading)
//   reload: true              reloads the page
//   dev: { scene: "routine" } or { bot: {…} } or { bridge: { up: false } }   changes the fake environment (POST
//   /__dev/scene, /__dev/bot, /__dev/bridge)
//   waitFor: "selector"       waits until this element exists (at most 10 seconds)
//   eval: "…"                 runs some JS in the page (which can be an expression that returns a Promise) and prints
//   the result
//   type: ["selector", "text"]    fills text into an input (triggering input and change events)
//   files: ["selector", "path"]   chooses a file for a file input
//   click: "selector"         clicks the first matching element (calls its click() directly)
//   press: "text" or ["text", "selector of the scope"]   clicks the button with this text
//   mouse: "selector" / hover: "selector"          really clicks with the mouse / moves the mouse there
//   key: "Tab"                presses a key
//   wait: milliseconds        waits a while
//   shot: "name.png"          saves a screenshot in the --out directory; with full: true in the same step, of the
//   whole page
// Errors in the page (console.error, uncaught exceptions, failed requests) are printed, and the last line has their
// number.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

type Json = Record<string, any>

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`)
  return i !== -1 ? process.argv[i + 1] : undefined
}
const BASE = arg('base') ?? 'http://127.0.0.1:28771'
const OUT = path.resolve(arg('out') ?? '../.shots')
const planText = arg('plan') ?? (arg('plan-file') ? fs.readFileSync(arg('plan-file')!, 'utf8') : '[]')
const plan = JSON.parse(planText) as Json[]

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-shots-'))
// --password-store=basic: doesn't ask the system's keyring (when that service doesn't answer, every start of Chrome
// would wait 25 seconds for nothing)
const chrome = spawn(
  arg('chrome') ?? 'google-chrome',
  ['--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--password-store=basic', '--hide-scrollbars', '--force-color-profile=srgb', '--enable-unsafe-swiftshader', '--window-size=1360,900', 'about:blank'],
  { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
)
const toChrome = chrome.stdio[3] as NodeJS.WritableStream
const fromChrome = chrome.stdio[4] as NodeJS.ReadableStream

let nextId = 1
const waiting = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>()
const problems: string[] = []
let buffer = ''
fromChrome.on('data', (chunk: Buffer) => {
  buffer += chunk.toString('utf8')
  for (;;) {
    const end = buffer.indexOf('\0')
    if (end < 0) break
    const msg = JSON.parse(buffer.slice(0, end)) as Json
    buffer = buffer.slice(end + 1)
    if (typeof msg.id === 'number') {
      const w = waiting.get(msg.id)
      waiting.delete(msg.id)
      if (msg.error) w?.reject(new Error(`${msg.error.message}`))
      else w?.resolve(msg.result ?? {})
    } else if (msg.method === 'Runtime.exceptionThrown') {
      problems.push(`Uncaught exception: ${msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text}`)
    } else if (msg.method === 'Runtime.consoleAPICalled' && (msg.params.type === 'error' || msg.params.type === 'warning')) {
      problems.push(`console.${msg.params.type}: ${(msg.params.args ?? []).map((a: Json) => a.value ?? a.description ?? '').join(' ')}`)
    } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
      problems.push(`Page error: ${msg.params.entry.text} ${msg.params.entry.url ?? ''}`)
    }
  }
})

function send(method: string, params: Json = {}, sessionId?: string): Promise<Json> {
  const id = nextId++
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject })
    toChrome.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`)
  })
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function main(): Promise<void> {
  fs.mkdirSync(OUT, { recursive: true })
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  const page = (method: string, params: Json = {}): Promise<Json> => send(method, params, sessionId)
  await page('Page.enable')
  await page('Runtime.enable')
  await page('Log.enable')
  // A headless window has no focus: let the page believe it has, otherwise Tab doesn't move
  await page('Emulation.setFocusEmulationEnabled', { enabled: true })
  const evaluate = async (expression: string): Promise<unknown> => {
    const res = await page('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true })
    if (res.exceptionDetails) throw new Error(`Script failed in the page: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`)
    return res.result?.value
  }
  let size: [number, number] = [1360, 900]
  let scale = 1
  const setSize = (w: number, h: number): Promise<Json> => page('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: scale, mobile: false })
  await setSize(...size)

  // Log in: get the password from the fake environment (GET /__dev) and send the login request in the page for the
  // session cookie
  await page('Page.navigate', { url: `${BASE}/` })
  await sleep(600)
  const dev = (await (await fetch(`${BASE}/__dev`)).json().catch(() => ({}))) as Json
  const password = arg('password') ?? dev.password
  if (password) {
    const ok = await evaluate(`fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:${JSON.stringify(password)}})}).then(r=>r.status)`)
    if (ok !== 200) console.log(`Login failed: HTTP ${String(ok)}`)
    await page('Page.navigate', { url: `${BASE}/` })
    await sleep(1200)
  }

  const find = (selector: string, what: string): Promise<[number, number]> =>
    evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({block:'center'}); const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2] })()`).then((box) => {
      if (!box) throw new Error(`Nothing to ${what} at ${selector}`)
      return box as [number, number]
    })
  const actions: Record<string, (value: any, step: Json) => Promise<void>> = {
    size: async (v) => {
      size = v
      await setSize(size[0], size[1])
    },
    scale: async (v) => {
      scale = Number(v)
      await setSize(size[0], size[1])
    },
    dev: async (v) => {
      if (v.scene) await fetch(`${BASE}/__dev/scene`, { method: 'POST', body: JSON.stringify({ name: v.scene }) })
      if (v.bot) await fetch(`${BASE}/__dev/bot`, { method: 'POST', body: JSON.stringify(v.bot) })
      if (v.bridge) await fetch(`${BASE}/__dev/bridge`, { method: 'POST', body: JSON.stringify(v.bridge) })
    },
    goto: async (v) => {
      if (v.startsWith('#')) await evaluate(`location.hash = ${JSON.stringify(v)}`)
      else await page('Page.navigate', { url: v.startsWith('http') ? v : `${BASE}${v}` })
    },
    reload: async () => void (await page('Page.reload')),
    waitFor: async (v) => {
      const deadline = Date.now() + 10_000
      while (!(await evaluate(`!!document.querySelector(${JSON.stringify(v)})`))) {
        if (Date.now() > deadline) throw new Error(`Never appeared: ${v}`)
        await sleep(100)
      }
    },
    eval: async (v) => console.log(`eval → ${JSON.stringify(await evaluate(v))}`),
    files: async (v) => {
      const doc = await page('DOM.getDocument')
      const node = await page('DOM.querySelector', { nodeId: doc.root.nodeId, selector: v[0] })
      if (!node.nodeId) throw new Error(`No file input at ${v[0]}`)
      await page('DOM.setFileInputFiles', { nodeId: node.nodeId, files: v.slice(1) })
    },
    type: async (v) => {
      const found = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(v[0])}); if (!el) return false; el.focus(); el.value = ${JSON.stringify(v[1])}; el.dispatchEvent(new Event('input', {bubbles:true})); el.dispatchEvent(new Event('change', {bubbles:true})); return true })()`)
      if (!found) throw new Error(`Nothing to fill in at ${v[0]}`)
    },
    click: async (v) => {
      const found = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(v)}); if (!el) return false; el.scrollIntoView({block:'center'}); el.click(); return true })()`)
      if (!found) throw new Error(`Nothing to click at ${v}`)
    },
    // Clicks a button: the one whose text is exactly text, inside within (a selector, optional)
    press: async (v) => {
      const [text, within] = Array.isArray(v) ? v : [v, 'body']
      const found = await evaluate(`(() => { const root = [...document.querySelectorAll(${JSON.stringify(within)})].filter((r) => r.offsetParent !== null || r === document.body); for (const r of root) { const b = [...r.querySelectorAll('button, a.button, summary')].find((x) => x.textContent.trim() === ${JSON.stringify(text)} && x.offsetParent !== null); if (b) { b.scrollIntoView({block:'center'}); b.click(); return true } } return false })()`)
      if (!found) throw new Error(`No button labelled "${text}" (inside ${within})`)
    },
    hover: async (v) => {
      const box = await find(v, 'hover over')
      await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box[0], y: box[1] })
    },
    // Really clicks with the mouse (triggering hover, focus and so on), while click calls the element's click()
    // directly
    mouse: async (v) => {
      const box = await find(v, 'click')
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page('Input.dispatchMouseEvent', { type, x: box[0], y: box[1], button: 'left', clickCount: 1 })
    },
    key: async (v) => {
      // Can be written as "Tab×5" to press it several times
      const [name, times] = String(v).split('×')
      const code = name === 'Tab' ? 9 : name === 'Enter' ? 13 : name === ' ' ? 32 : name === 'Escape' ? 27 : 0
      for (let n = 0; n < Number(times ?? 1); n++) {
        await page('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: name, code: name === ' ' ? 'Space' : name, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code })
        if (name === 'Enter' || name === ' ') await page('Input.dispatchKeyEvent', { type: 'char', text: name === 'Enter' ? '\r' : ' ' })
        await page('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name === ' ' ? 'Space' : name, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code })
      }
    },
    wait: (v) => sleep(v),
    shot: async (v, step) => {
      if (step.full) {
        const height = (await evaluate('Math.max(document.documentElement.scrollHeight, ...[...document.querySelectorAll(".main, .side, .page:not([hidden])")].map((e) => e.scrollHeight + 40))')) as number
        await setSize(size[0], Math.min(6000, height))
        await sleep(300)
      }
      const { data } = await page('Page.captureScreenshot', { format: 'png' })
      const file = path.join(OUT, v)
      fs.writeFileSync(file, Buffer.from(data, 'base64'))
      console.log(`Screenshot → ${file}`)
      if (step.full) await setSize(size[0], size[1])
    },
    full: async () => {},
  }
  for (const step of plan) {
    // The actions of a step are done in the order written
    for (const [name, value] of Object.entries(step)) {
      const action = actions[name]
      if (!action) throw new Error(`Unknown action in the plan: ${name}`)
      await action(value, step)
    }
  }
  for (const p of problems) console.log(p)
  console.log(`Page errors: ${problems.length}`)
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e)
    for (const p of problems) console.log(p)
    process.exitCode = 1
  })
  .finally(() => {
    chrome.kill('SIGKILL')
    setTimeout(() => {
      fs.rmSync(profile, { recursive: true, force: true })
      process.exit()
    }, 300)
  })
