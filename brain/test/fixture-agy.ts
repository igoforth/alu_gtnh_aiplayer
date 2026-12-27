// A stand-in for the Antigravity CLI in headless mode, run as a real process by the antigravity adapter's tests.
// It reads its turns from the file named in FAKE_AGY_SCRIPT, one list of steps for each user message it is given,
// and writes what it was started with and what it heard to the file named in FAKE_AGY_LOG, one JSON line each.

import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

type Step = { say: string } | { call: { name: string; args: unknown } } | { fail: string } | { exit: number }

const turns = JSON.parse(readFileSync(process.env.FAKE_AGY_SCRIPT!, 'utf8')) as Step[][]
const log = (entry: Record<string, unknown>) => appendFileSync(process.env.FAKE_AGY_LOG!, `${JSON.stringify(entry)}\n`)
const out = (event: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(event)}\n`)
const step = (update: Record<string, unknown>) => out({ event: 'step_update', step_update: { conversation_id: 'c1', ...update } })

const agent = path.join(process.cwd(), '.agents', 'agents', 'aiplayer.md')
const configFile = path.join(process.cwd(), '.agents', 'mcp_config.json')
const config = existsSync(configFile) ? (JSON.parse(readFileSync(configFile, 'utf8')) as { mcpServers: Record<string, { serverUrl: string; headers: Record<string, string>; timeoutSeconds: number; tools: unknown }> }) : undefined
log({ started: { args: process.argv.slice(2), agent: readFileSync(agent, 'utf8'), config, env: { GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? null } } })

let client: Client | undefined
async function tools(): Promise<Client> {
  if (client) return client
  const server = config!.mcpServers.brain!
  client = new Client({ name: 'agy', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(server.serverUrl), { requestInit: { headers: server.headers } }))
  log({ listed: (await client.listTools()).tools.map((tool) => tool.name) })
  return client
}

out({ event: 'init', conversation_id: 'c1', init: { cwd: process.cwd(), tools: [], permission_mode: 'request-review' } })
let index = 0
let turn = 0
for await (const line of createInterface({ input: process.stdin })) {
  const heard = (JSON.parse(line) as { message: { content: string } }).message.content
  log({ heard })
  step({ step_index: index++, state: 'DONE', step_type: 'user_input' })
  let response = ''
  let failed: string | undefined
  for (const s of turns[turn++] ?? []) {
    if ('say' in s) {
      step({ step_index: index, state: 'ACTIVE', step_type: 'agent_response', text_delta: s.say })
      step({ step_index: index++, state: 'DONE', step_type: 'agent_response', text_delta: '\n', usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 2, cache_read_tokens: 100, total_tokens: 15 } })
      response = `${s.say}\n`
    } else if ('call' in s) {
      const mcp = await tools()
      const name = `mcp_brain_${s.call.name}`
      step({ step_index: index, state: 'ACTIVE', step_type: 'tool', tool_name: name, tool_info: { name, parameters: s.call.args } })
      const answer = await mcp.callTool({ name: s.call.name, arguments: s.call.args as Record<string, unknown> })
      log({ answer })
      step({ step_index: index++, state: 'DONE', step_type: 'tool', tool_name: name })
    } else if ('fail' in s) failed = s.fail
    else process.exit(s.exit)
  }
  out({ event: 'result', result: failed === undefined ? { conversation_id: 'c1', status: 'SUCCESS', response } : { conversation_id: 'c1', status: 'ERROR', response: '', error: failed } })
}
await client?.close()
