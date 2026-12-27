// A stand-in for Claude Code's account commands, run as a real process by the tests. Its login is the file named in
// FAKE_CLAUDE_LOGIN: present when signed in, holding what `claude auth status` answers.

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const file = process.env.FAKE_CLAUDE_LOGIN!
const [group, command] = process.argv.slice(2)
if (group !== 'auth') process.exit(2)
if (command === 'status') {
  console.log(existsSync(file) ? readFileSync(file, 'utf8') : JSON.stringify({ loggedIn: false, authMethod: 'none' }))
  process.exit(existsSync(file) ? 0 : 1)
} else if (command === 'login') {
  process.stdout.write(`Opening browser to sign in…\nIf the browser didn't open, visit:\n\u001b]8;;https://claude.ai/oauth/authorize?abc\u0007https://claude.ai/oauth/authorize?abc\u001b]8;;\u0007\nPaste code here if prompted > `)
  let code = ''
  for await (const line of createInterface({ input: process.stdin })) {
    code = line
    break
  }
  if (code !== 'good-code') {
    console.log('\nLogin failed: Invalid code')
    process.exit(1)
  }
  writeFileSync(file, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'steve@example.com', subscriptionType: 'max', browser: process.env.BROWSER ?? null }))
  console.log('Login successful.')
  process.exit(0)
} else if (command === 'logout') {
  rmSync(file, { force: true })
} else process.exit(2)
