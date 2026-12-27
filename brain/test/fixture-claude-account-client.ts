// A Claude Code account whose Claude Code is the stand-in process of fixture-claude-account.ts.

import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { onTestFinished } from 'vitest'
import type { SpawnFn } from '../src/llm/antigravity.ts'
import { ClaudeCodeAccount } from '../src/llm/claude-code-account.ts'

const FIXTURE = path.join(import.meta.dirname, 'fixture-claude-account.ts')

/** `signedIn`: what its status answers from the start. `installed`: false for a packaged brain that has not fetched Claude Code yet. */
export function fakeClaudeAccount(opts: { signedIn?: Record<string, unknown>; installed?: boolean } = {}): { account: ClaudeCodeAccount; file: string; fetched: () => number } {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'aiplayer-claude-account-')), 'login')
  if (opts.signedIn) writeFileSync(file, JSON.stringify(opts.signedIn))
  let have = opts.installed !== false
  let fetched = 0
  const run: SpawnFn = (_command, args, options) => spawn(process.execPath, [FIXTURE, ...args], { cwd: options.cwd, env: { ...options.env, FAKE_CLAUDE_LOGIN: file }, stdio: 'pipe' })
  const account = new ClaudeCodeAccount({
    spawn: run,
    executable: (install) => {
      if (!have && install) {
        have = true
        fetched++
      }
      return Promise.resolve(have ? 'claude' : undefined)
    },
  })
  onTestFinished(() => account.close())
  return { account, file, fetched: () => fetched }
}
