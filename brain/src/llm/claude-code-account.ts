// The sign-in of Claude Code, driven for the panel: who is signed in, signing in by pasting a code, and signing out.
// All of it is Claude Code's own (`claude auth status`, `claude auth login`, `claude auth logout`), run with the
// executable the brain's sessions use: Claude Code keeps the login of the system user the brain runs as, and no token
// passes through the brain.

import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { claudeCodeExecutable } from './agent-sdk.ts'
import type { SpawnFn } from './antigravity.ts'
import { childEnv } from './claude-code.ts'
import { CodeLogin, runCli } from './cli-account.ts'
import type { CliLogin } from './cli-account.ts'
import { asText } from './http.ts'
import { isRecord } from '../util.ts'

/** How long an answer of Claude Code's about the account is good for. */
const FRESH_MS = 15_000
/** The address of the sign-in page, in what Claude Code prints (inside the escape codes of a terminal link). */
const SIGN_IN_URL = /https:\/\/[^\s\u0007\u001b]+/
/** The sign-in methods that draw on a Claude subscription, as `claude auth status` names them. */
const PLAN_METHODS = new Set(['claude.ai', 'oauth_token'])

export interface ClaudeCodeStatus {
  /** The Claude Code executable is on this machine. A packaged brain fetches it on first use, or when a sign-in starts. */
  installed: boolean
  signedIn: boolean
  /** How it is signed in, as Claude Code names it: claude.ai, oauth_token, api_key, … */
  method: string
  /** The sign-in draws on a Claude subscription, which is what this model kind uses. */
  onPlan: boolean
  email: string
  /** The plan's type, as Claude Code names it (pro, max, …). */
  plan: string
  login: CliLogin | null
}

/** What `claude auth status --json` says. */
export function parseAuthStatus(output: string): Pick<ClaudeCodeStatus, 'signedIn' | 'method' | 'onPlan' | 'email' | 'plan'> {
  let data: unknown
  try {
    data = JSON.parse(output.slice(output.indexOf('{')))
  } catch {
    data = undefined
  }
  const said = isRecord(data) ? data : {}
  const signedIn = said.loggedIn === true
  const method = signedIn ? asText(said.authMethod) || 'unknown' : 'none'
  return { signedIn, method, onPlan: signedIn && PLAN_METHODS.has(method), email: asText(said.email), plan: asText(said.subscriptionType) }
}

export class ClaudeCodeAccount {
  private run: SpawnFn
  private log: (line: string) => void
  private executable: (install: boolean) => Promise<string | undefined>
  private login: CodeLogin
  private known: { at: number; status: Omit<ClaudeCodeStatus, 'login'> } | undefined

  constructor(opts: { spawn?: SpawnFn; executable?: (install: boolean) => Promise<string | undefined>; log?: (line: string) => void } = {}) {
    this.run = opts.spawn ?? ((command, args, options) => spawn(command, args, { ...options, stdio: 'pipe' }))
    this.log = opts.log ?? (() => {})
    this.executable = opts.executable ?? ((install) => claudeCodeExecutable({ install, log: this.log }))
    this.login = new CodeLogin({ name: 'Claude Code', page: SIGN_IN_URL, log: this.log, signedIn: () => void (this.known = undefined) })
  }

  /** Who is signed in and how a sign-in under way stands. */
  async status(): Promise<ClaudeCodeStatus> {
    if (!this.known || Date.now() - this.known.at > FRESH_MS) {
      const none = { installed: false, signedIn: false, method: 'none', onPlan: false, email: '', plan: '' }
      const executable = await this.executable(false).catch(() => undefined)
      const asked = executable ? await runCli(this.run, executable, ['auth', 'status', '--json'], { cwd: tmpdir(), env: childEnv({}) }) : undefined
      this.known = { at: Date.now(), status: asked && !asked.missing ? { installed: true, ...parseAuthStatus(asked.out) } : none }
    }
    return { ...this.known.status, login: this.login.view }
  }

  /**
   * Starts Claude Code's sign-in with a Claude subscription and waits for the address of the page to open. Claude Code
   * would open a browser on this machine itself; it is given one that does nothing, since the owner's browser is
   * where the panel is.
   */
  startLogin(): Promise<void> {
    return this.login.start(async () => {
      const executable = await this.executable(true)
      if (!executable) throw new Error('Claude Code is not on the machine the brain runs on, and this brain has no way to fetch it')
      const env = { ...childEnv({}), ...(process.platform === 'win32' ? {} : { BROWSER: 'true' }) }
      return this.run(executable, ['auth', 'login', '--claudeai'], { cwd: tmpdir(), env })
    })
  }

  /** Gives Claude Code the code its page showed, and waits for it to finish. */
  completeLogin(code: string): Promise<void> {
    return this.login.complete(code)
  }

  cancelLogin(): void {
    this.login.cancel()
  }

  /** Signs Claude Code out for the system user; true when it said it did. */
  async signOut(): Promise<boolean> {
    this.login.cancel()
    const executable = await this.executable(false).catch(() => undefined)
    const ran = executable ? await runCli(this.run, executable, ['auth', 'logout'], { cwd: tmpdir(), env: childEnv({}) }) : undefined
    this.known = undefined
    return ran?.code === 0
  }

  close(): void {
    this.login.cancel()
  }
}
