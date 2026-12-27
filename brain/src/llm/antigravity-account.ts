// The sign-in of the Antigravity CLI, driven for the panel: who is signed in, signing in by pasting a code, signing
// out, and what is left of the plan's limits. All of it is the CLI's own (`agy login`, `agy logout`, `agy usage`): the
// CLI keeps the login of the system user the brain runs as, and no token passes through the brain.

import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { childEnv, executable } from './antigravity.ts'
import type { SpawnFn } from './antigravity.ts'
import { asNumber, asText } from './http.ts'
import { errorText } from '../util.ts'

/** How long a sign-in waits for its code before it is given up. */
const LOGIN_MS = 10 * 60_000
/** How long the CLI gets to print the sign-in address, and to finish after the code. */
const STEP_MS = 60_000
const COMMAND_MS = 30_000
/** How long an answer of the CLI's about the account is good for. */
const FRESH_MS = 15_000
const SIGN_IN_URL = /https:\/\/accounts\.google\.com\/\S+/

export interface AntigravityLogin {
  state: 'pending' | 'finishing' | 'failed'
  /** While it waits: the page to open. */
  url?: string
  error?: string
}

export interface AntigravityLimit {
  /** The models that share it, as the CLI names the group. */
  group: string
  window: string
  /** 0 to 1. */
  remaining: number
  resetsAt?: string
}

export interface AntigravityStatus {
  /** The CLI was found on this machine. */
  installed: boolean
  signedIn: boolean
  /** Who is signed in, as the CLI says it. */
  account: string
  limits: AntigravityLimit[]
  login: AntigravityLogin | null
}

type Ran = { code: number | null; out: string; err: string; missing: boolean }

/** `agy login --status` says: Signed in as <who> (<how>). */
export function signedInAs(output: string): string | undefined {
  return /Signed in as (.+?)(?: \(|\.?\s*$)/m.exec(output)?.[1]
}

/** The limits in `agy usage --json`. */
export function parseLimits(json: string): AntigravityLimit[] {
  let data: unknown
  try {
    data = (JSON.parse(json) as { command?: { data?: unknown } }).command?.data
  } catch {
    return []
  }
  const groups = (data as { groups?: unknown } | undefined)?.groups
  if (!Array.isArray(groups)) return []
  return groups.flatMap((group: { name?: unknown; buckets?: unknown }) =>
    (Array.isArray(group.buckets) ? group.buckets : []).flatMap((bucket: Record<string, unknown>) =>
      typeof bucket.remaining_fraction === 'number'
        ? [{ group: asText(group.name), window: asText(bucket.window), remaining: asNumber(bucket.remaining_fraction), ...(asText(bucket.reset_time) ? { resetsAt: asText(bucket.reset_time) } : {}) }]
        : [],
    ),
  )
}

export class AntigravityAccount {
  private run: SpawnFn
  private log: (line: string) => void
  private login: AntigravityLogin | null = null
  private signingIn: { child: ReturnType<SpawnFn>; timer: ReturnType<typeof setTimeout>; err: string[] } | undefined
  private known: { at: number; installed: boolean; signedIn: boolean; account: string; limits: AntigravityLimit[] } | undefined

  constructor(opts: { spawn?: SpawnFn; log?: (line: string) => void } = {}) {
    this.run = opts.spawn ?? ((command, args, options) => spawn(command, args, { ...options, stdio: 'pipe' }))
    this.log = opts.log ?? (() => {})
  }

  private command(args: string[]): Promise<Ran> {
    return new Promise((resolve) => {
      const out: string[] = []
      const err: string[] = []
      let missing = false
      const child = this.run(executable(), args, { cwd: tmpdir(), env: childEnv() })
      const timer = setTimeout(() => child.kill(), COMMAND_MS)
      child.stdout.on('data', (chunk: Buffer) => out.push(chunk.toString('utf8')))
      child.stderr.on('data', (chunk: Buffer) => err.push(chunk.toString('utf8')))
      child.stdin.on('error', () => {})
      child.stdin.end()
      child.on('error', (e) => {
        missing = (e as NodeJS.ErrnoException).code === 'ENOENT'
        err.push(errorText(e))
        clearTimeout(timer)
        resolve({ code: null, out: out.join(''), err: err.join(''), missing })
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve({ code, out: out.join(''), err: err.join(''), missing })
      })
    })
  }

  /** Who is signed in, what is left of the limits, and how a sign-in under way stands. */
  async status(): Promise<AntigravityStatus> {
    if (!this.known || Date.now() - this.known.at > FRESH_MS) {
      const asked = await this.command(['login', '--status'])
      const signedIn = asked.code === 0
      const usage = signedIn ? await this.command(['usage', '--json']) : undefined
      this.known = { at: Date.now(), installed: !asked.missing, signedIn, account: signedIn ? (signedInAs(asked.out) ?? '') : '', limits: usage?.code === 0 ? parseLimits(usage.out) : [] }
    }
    const { installed, signedIn, account, limits } = this.known
    return { installed, signedIn, account, limits, login: this.login }
  }

  /** Starts the CLI's sign-in that takes a pasted code, and waits for the address of the page to open. */
  async startLogin(): Promise<void> {
    this.cancelLogin()
    const child = this.run(executable(), ['login', '--no-browser'], { cwd: tmpdir(), env: childEnv() })
    const err: string[] = []
    const mine = { child, err, timer: setTimeout(() => this.fail(mine, 'the sign-in was not finished within ten minutes'), LOGIN_MS) }
    mine.timer.unref?.()
    this.signingIn = mine
    this.login = { state: 'pending' }
    child.stdin.on('error', () => {})
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk.toString('utf8')))
    child.on('error', (e) => this.fail(mine, (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'the agy executable was not found on the machine the brain runs on' : errorText(e)))
    child.on('close', (code) => this.ended(mine, code))
    let printed = ''
    await new Promise<void>((resolve) => {
      const giveUp = setTimeout(resolve, STEP_MS)
      const done = () => {
        clearTimeout(giveUp)
        resolve()
      }
      child.stdout.on('data', (chunk: Buffer) => {
        printed += chunk.toString('utf8')
        const url = SIGN_IN_URL.exec(printed)?.[0]
        if (!url || this.signingIn !== mine || this.login?.url) return
        this.login = { state: 'pending', url }
        done()
      })
      child.on('close', done)
      child.on('error', done)
    })
    if (this.signingIn === mine && !this.login?.url) this.fail(mine, 'the Antigravity CLI did not print a sign-in address')
  }

  /** Gives the CLI the code, or the whole address, that Google's page ended on, and waits for it to finish. */
  async completeLogin(code: string): Promise<void> {
    const mine = this.signingIn
    const pasted = code.trim()
    if (!mine || this.login?.state !== 'pending' || pasted === '' || /[\r\n]/.test(pasted)) return
    this.login = { ...this.login, state: 'finishing' }
    await new Promise<void>((resolve) => {
      const giveUp = setTimeout(() => {
        this.fail(mine, 'the Antigravity CLI did not finish the sign-in in time')
        resolve()
      }, STEP_MS)
      mine.child.on('close', () => {
        clearTimeout(giveUp)
        resolve()
      })
      mine.child.stdin.end(`${pasted}\n`)
    })
  }

  cancelLogin(): void {
    const mine = this.signingIn
    this.signingIn = undefined
    this.login = null
    if (!mine) return
    clearTimeout(mine.timer)
    mine.child.kill()
  }

  /** Signs the CLI out for the system user; true when it said it did. */
  async signOut(): Promise<boolean> {
    this.cancelLogin()
    const ran = await this.command(['logout'])
    this.known = undefined
    return ran.code === 0
  }

  close(): void {
    this.cancelLogin()
  }

  private fail(mine: NonNullable<AntigravityAccount['signingIn']>, error: string): void {
    if (this.signingIn !== mine) return
    this.signingIn = undefined
    clearTimeout(mine.timer)
    mine.child.kill()
    this.login = { state: 'failed', error }
    this.log(`[antigravity] sign-in failed: ${error}`)
  }

  private ended(mine: NonNullable<AntigravityAccount['signingIn']>, code: number | null): void {
    if (this.signingIn !== mine) return
    if (code !== 0) {
      this.fail(mine, mine.err.join('').trim().replace(/^Error:\s*/, '') || `agy login ended with exit ${code}`)
      return
    }
    this.signingIn = undefined
    clearTimeout(mine.timer)
    this.login = null
    this.known = undefined
    this.log('[antigravity] signed in')
  }
}
