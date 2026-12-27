// The sign-in of the Antigravity CLI, driven for the panel: who is signed in, signing in by pasting a code, signing
// out, and what is left of the plan's limits. All of it is the CLI's own (`agy login`, `agy logout`, `agy usage`): the
// CLI keeps the login of the system user the brain runs as, and no token passes through the brain.

import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { antigravityExecutable, childEnv } from './antigravity.ts'
import type { SpawnFn } from './antigravity.ts'
import { CodeLogin, runCli } from './cli-account.ts'
import type { CliLogin, Ran } from './cli-account.ts'
import { asNumber, asText } from './http.ts'

/** How long an answer of the CLI's about the account is good for. */
const FRESH_MS = 15_000
const SIGN_IN_URL = /https:\/\/accounts\.google\.com\/\S+/

export interface AntigravityLimit {
  /** The models that share it, as the CLI names the group. */
  group: string
  window: string
  /** 0 to 1. */
  remaining: number
  resetsAt?: string
}

export interface AntigravityStatus {
  /** The CLI is on this machine. Where it is not, the brain fetches it when a sign-in starts or a model is first used. */
  installed: boolean
  signedIn: boolean
  /** Who is signed in, as the CLI says it. */
  account: string
  limits: AntigravityLimit[]
  login: CliLogin | null
}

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
  private executable: (install: boolean) => Promise<string | undefined>
  private login: CodeLogin
  private known: { at: number; installed: boolean; signedIn: boolean; account: string; limits: AntigravityLimit[] } | undefined

  constructor(opts: { spawn?: SpawnFn; executable?: (install: boolean) => Promise<string | undefined>; log?: (line: string) => void } = {}) {
    this.run = opts.spawn ?? ((command, args, options) => spawn(command, args, { ...options, stdio: 'pipe' }))
    this.executable = opts.executable ?? ((install) => antigravityExecutable({ install, ...(opts.log ? { log: opts.log } : {}) }))
    this.login = new CodeLogin({ name: 'agy', page: SIGN_IN_URL, log: opts.log ?? (() => {}), signedIn: () => void (this.known = undefined) })
  }

  /** Runs a command of the CLI's when the machine has the CLI. */
  private async command(args: string[]): Promise<Ran | undefined> {
    const executable = await this.executable(false).catch(() => undefined)
    return executable ? runCli(this.run, executable, args, { cwd: tmpdir(), env: childEnv() }) : undefined
  }

  /** Who is signed in, what is left of the limits, and how a sign-in under way stands. */
  async status(): Promise<AntigravityStatus> {
    if (!this.known || Date.now() - this.known.at > FRESH_MS) {
      const asked = await this.command(['login', '--status'])
      const signedIn = asked?.code === 0
      const usage = signedIn ? await this.command(['usage', '--json']) : undefined
      this.known = { at: Date.now(), installed: asked !== undefined && !asked.missing, signedIn, account: signedIn ? (signedInAs(asked!.out) ?? '') : '', limits: usage?.code === 0 ? parseLimits(usage.out) : [] }
    }
    const { installed, signedIn, account, limits } = this.known
    return { installed, signedIn, account, limits, login: this.login.view }
  }

  /** Starts the CLI's sign-in that takes a pasted code, and waits for the address of the page to open. */
  startLogin(): Promise<void> {
    return this.login.start(async () => {
      const executable = await this.executable(true)
      if (!executable) throw new Error('the Antigravity CLI is not on the machine the brain runs on')
      return this.run(executable, ['login', '--no-browser'], { cwd: tmpdir(), env: childEnv() })
    })
  }

  /** Gives the CLI the code, or the whole address, that Google's page ended on, and waits for it to finish. */
  completeLogin(code: string): Promise<void> {
    return this.login.complete(code)
  }

  cancelLogin(): void {
    this.login.cancel()
  }

  /** Signs the CLI out for the system user; true when it said it did. */
  async signOut(): Promise<boolean> {
    this.login.cancel()
    const ran = await this.command(['logout'])
    this.known = undefined
    return ran?.code === 0
  }

  close(): void {
    this.login.cancel()
  }
}
