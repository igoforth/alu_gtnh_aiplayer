// A stand-in for the Antigravity CLI's account commands, run as a real process by the tests. Its login is the file
// named in FAKE_AGY_LOGIN: present when signed in, holding who.

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const file = process.env.FAKE_AGY_LOGIN!
const [command, flag] = process.argv.slice(2)
if (command === 'login' && flag === '--status') {
  if (!existsSync(file)) {
    console.error("Error: not signed in; run 'agy login' to sign in")
    process.exit(1)
  }
  console.log(`Signed in as ${readFileSync(file, 'utf8')} (Google OAuth).`)
} else if (command === 'login' && flag === '--no-browser') {
  console.log('Open this URL in a browser to sign in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?state=s1\n\nPaste the authorization code (or full callback URL) and press Enter:')
  let code = ''
  for await (const line of createInterface({ input: process.stdin })) {
    code = line
    break
  }
  if (code !== 'good-code') {
    console.error(code === '' ? 'Error: login cancelled: no authorization code was entered' : 'Error: the authorization code was not accepted')
    process.exit(1)
  }
  writeFileSync(file, 'steve@example.com')
  console.log("Signed in.")
  process.exit(0)
} else if (command === 'logout') {
  rmSync(file, { force: true })
} else if (command === 'usage') {
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.5, reset_time: '2026-12-28T17:43:47Z' }, { window: '5h', remaining_fraction: 1 }] }] } } }))
} else process.exit(2)
