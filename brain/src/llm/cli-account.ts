// What the accounts of the command-line programs the brain runs as models share (Claude Code, the Antigravity CLI):
// running one of the program's own commands, and its sign-in that prints a page to open and takes a pasted code.
// The program keeps the login for the system user the brain runs as; no token passes through the brain.

import type { SpawnFn } from './antigravity.ts'
import { errorText } from '../util.ts'

/** How long a sign-in waits for its code before it is given up. */
const LOGIN_MS = 10 * 60_000
/** How long the program gets to print the sign-in address, and to finish after the code. */
const STEP_MS = 60_000
const COMMAND_MS = 30_000

type Child = ReturnType<SpawnFn>
type Env = Record<string, string | undefined>

export interface CliLogin {
  state: 'pending' | 'finishing' | 'failed'
  /** While it waits: the page to open. */
  url?: string
  error?: string
}

export interface Ran {
  code: number | null
  out: string
  err: string
  /** The program could not be started because it is not there. */
  missing: boolean
}

/** Runs one command of the program to its end, with nothing on its input. */
export function runCli(run: SpawnFn, command: string, args: string[], options: { cwd: string; env: Env }): Promise<Ran> {
  return new Promise((resolve) => {
    const out: string[] = []
    const err: string[] = []
    const child = run(command, args, options)
    const timer = setTimeout(() => child.kill(), COMMAND_MS)
    const end = (code: number | null, missing: boolean) => {
      clearTimeout(timer)
      resolve({ code, out: out.join(''), err: err.join(''), missing })
    }
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk.toString('utf8')))
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk.toString('utf8')))
    child.stdin.on('error', () => {})
    child.stdin.end()
    child.on('error', (e) => {
      err.push(errorText(e))
      end(null, (e as NodeJS.ErrnoException).code === 'ENOENT')
    })
    child.on('close', (code) => end(code, false))
  })
}

/** A sign-in of the program's own: it prints the page to open, and takes the code that page gives on its input. */
export class CodeLogin {
  /** How the sign-in stands; null when none is under way or the last one succeeded. */
  view: CliLogin | null = null
  private current: { child: Child; timer: ReturnType<typeof setTimeout>; printed: string[] } | undefined
  private opts: { name: string; page: RegExp; log: (line: string) => void; signedIn: () => void }

  /** `page`: what the address of the page looks like in what the program prints. */
  constructor(opts: { name: string; page: RegExp; log: (line: string) => void; signedIn: () => void }) {
    this.opts = opts
  }

  /** Starts the program's sign-in and waits for the address of the page to open. */
  async start(spawnLogin: () => Child | Promise<Child>): Promise<void> {
    this.cancel()
    this.view = { state: 'pending' }
    let child: Child
    try {
      child = await spawnLogin()
    } catch (e) {
      this.view = { state: 'failed', error: errorText(e) }
      return
    }
    const printed: string[] = []
    const mine = { child, printed, timer: setTimeout(() => this.fail(mine, 'the sign-in was not finished within ten minutes'), LOGIN_MS) }
    mine.timer.unref?.()
    this.current = mine
    child.stdin.on('error', () => {})
    child.stderr.on('data', (chunk: Buffer) => printed.push(chunk.toString('utf8')))
    child.on('error', (e) => this.fail(mine, (e as NodeJS.ErrnoException).code === 'ENOENT' ? `the ${this.opts.name} executable was not found on the machine the brain runs on` : errorText(e)))
    child.on('close', (code) => this.ended(mine, code))
    await new Promise<void>((resolve) => {
      const giveUp = setTimeout(resolve, STEP_MS)
      const done = () => {
        clearTimeout(giveUp)
        resolve()
      }
      child.stdout.on('data', (chunk: Buffer) => {
        printed.push(chunk.toString('utf8'))
        const url = this.opts.page.exec(printed.join(''))?.[0]
        if (!url || this.current !== mine || this.view?.url) return
        this.view = { state: 'pending', url }
        done()
      })
      child.on('close', done)
      child.on('error', done)
    })
    if (this.current === mine && !this.view?.url) this.fail(mine, `${this.opts.name} did not print a sign-in address`)
  }

  /** Gives the program the code the page ended on, and waits for it to finish. */
  async complete(code: string): Promise<void> {
    const mine = this.current
    const pasted = code.trim()
    if (!mine || this.view?.state !== 'pending' || pasted === '' || /[\r\n]/.test(pasted)) return
    this.view = { ...this.view, state: 'finishing' }
    mine.printed.length = 0
    await new Promise<void>((resolve) => {
      const giveUp = setTimeout(() => {
        this.fail(mine, `${this.opts.name} did not finish the sign-in in time`)
        resolve()
      }, STEP_MS)
      mine.child.on('close', () => {
        clearTimeout(giveUp)
        resolve()
      })
      mine.child.stdin.write(`${pasted}\n`)
    })
  }

  cancel(): void {
    const mine = this.current
    this.current = undefined
    this.view = null
    if (!mine) return
    clearTimeout(mine.timer)
    mine.child.kill()
  }

  private fail(mine: NonNullable<CodeLogin['current']>, error: string): void {
    if (this.current !== mine) return
    this.current = undefined
    clearTimeout(mine.timer)
    mine.child.kill()
    this.view = { state: 'failed', error }
    this.opts.log(`[${this.opts.name}] sign-in failed: ${error}`)
  }

  private ended(mine: NonNullable<CodeLogin['current']>, code: number | null): void {
    if (this.current !== mine) return
    if (code !== 0) {
      // The program's last words, without the page's address or the prompt for the code
      const said = mine.printed.join('').split('\n').map((line) => line.trim()).filter((line) => line.length > 0 && !/https:\/\//.test(line) && !/>\s*$/.test(line))
      this.fail(mine, said.at(-1)?.replace(/^Error:\s*/, '') || `the sign-in ended with exit ${code}`)
      return
    }
    this.current = undefined
    clearTimeout(mine.timer)
    this.view = null
    this.opts.log(`[${this.opts.name}] signed in`)
    this.opts.signedIn()
  }
}
