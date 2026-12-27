// An Antigravity account whose CLI is the stand-in process of fixture-agy-account.ts.

import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { onTestFinished } from 'vitest'
import { AntigravityAccount } from '../src/llm/antigravity-account.ts'
import type { SpawnFn } from '../src/llm/antigravity.ts'

const FIXTURE = path.join(import.meta.dirname, 'fixture-agy-account.ts')

/** An account whose CLI is the stand-in; `signedIn` is who its login file names from the start. */
export function fakeAccount(signedIn?: string): AntigravityAccount {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'aiplayer-agy-account-')), 'login')
  if (signedIn) writeFileSync(file, signedIn)
  const run: SpawnFn = (_command, args, options) => spawn(process.execPath, [FIXTURE, ...args], { cwd: options.cwd, env: { ...options.env, FAKE_AGY_LOGIN: file }, stdio: 'pipe' })
  const account = new AntigravityAccount({ spawn: run, executable: () => Promise.resolve('agy') })
  onTestFinished(() => account.close())
  return account
}
