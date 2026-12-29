import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it, onTestFinished } from 'vitest'
import { createClient } from '../src/llm/index.ts'
import type { GenerateRequest, LlmClient, Message, ProviderConfig } from '../src/llm/index.ts'
import { appendToStepMessages } from '../src/agent/steps.ts'
import { childEnv, classifyAntigravityError, parseModels, promptText } from '../src/llm/antigravity.ts'
import type { SpawnFn } from '../src/llm/antigravity.ts'
import { REPLAY_NOTE } from '../src/llm/claude-code.ts'
import { sanitizeProvider } from '../src/store/config.ts'
import { assistant, has, toolCall, toolResult, user } from './helpers.ts'
import { GO_TO, SAY, fails } from './llm-harness.ts'

const CONFIG: ProviderConfig = { id: 'agy', label: 'Gemini', kind: 'antigravity', baseUrl: '', apiKey: '', model: 'gemini-test-low' }
const FIXTURE = path.join(import.meta.dirname, 'fixture-agy.ts')

type RawUsage = { input_tokens?: number; output_tokens?: number; thinking_tokens?: number; cache_read_tokens?: number; total_tokens?: number }
type Step = { say: string; usage?: RawUsage | false } | { call: { name: string; args: unknown } } | { resultUsage: RawUsage } | { fail: string } | { exit: number }
type Entry = { started?: { args: string[]; agent: string; config?: { mcpServers: { brain: { serverUrl: string; headers: Record<string, string>; timeoutSeconds: number; tools: unknown } } }; env: Record<string, unknown> }; heard?: string; listed?: string[]; answer?: unknown }

/**
 * A client whose Antigravity is the stand-in process: session n plays `scripts[n]`, one list of steps for each user
 * message it is given.
 */
function fakeAntigravity(scripts: Step[][][]): { client: LlmClient; log: (n: number) => Entry[]; running: () => boolean[]; dirs: string[] } {
  const dir = mkdtempSync(path.join(tmpdir(), 'aiplayer-agy-test-'))
  const children: ReturnType<typeof spawn>[] = []
  const dirs: string[] = []
  const run: SpawnFn = (_command, args, options) => {
    const n = children.length
    writeFileSync(path.join(dir, `script-${n}.json`), JSON.stringify(scripts[n] ?? []))
    const child = spawn(process.execPath, [FIXTURE, ...args], { cwd: options.cwd, env: { ...options.env, FAKE_AGY_SCRIPT: path.join(dir, `script-${n}.json`), FAKE_AGY_LOG: path.join(dir, `log-${n}.jsonl`) }, stdio: 'pipe' })
    children.push(child)
    dirs.push(options.cwd)
    return child
  }
  onTestFinished(() => {
    for (const child of children) child.kill()
    for (const session of dirs) rmSync(session, { recursive: true, force: true })
  })
  const log = (n: number): Entry[] => {
    const file = path.join(dir, `log-${n}.jsonl`)
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Entry) : []
  }
  return { client: createClient(CONFIG, { retry: false, antigravitySpawn: run }), log, running: () => children.map((child) => child.exitCode === null && child.signalCode === null), dirs }
}

const HELLO = user('hello')
const ask = (messages: Message[] = [HELLO], extra: Partial<GenerateRequest> = {}): GenerateRequest => ({ system: 'Be a bot.', tools: [SAY, GO_TO], messages, ...extra })
const gone = async (running: () => boolean[], n: number): Promise<void> => {
  for (let tries = 0; tries < 100 && running()[n]; tries++) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(running()[n], false, 'the process has ended')
}

describe('Antigravity adapter', () => {
  it('hands each tool call to the brain as a message of its own and gives its result to the waiting session, which goes on from there', async () => {
    const q = fakeAntigravity([[[{ say: 'On it.' }, { call: { name: 'say', args: { message: 'hi' } } }, { call: { name: 'go_to', args: { x: 3 } } }, { say: 'done' }]]])
    const first = await q.client.generate(ask())
    has(first, { stopReason: 'tool_use', model: 'gemini-test-low', usage: { inputTokens: 110, outputTokens: 5, cacheReadTokens: 100 } })
    assert.equal(first.message.content.length, 2)
    has(first.message.content[0], { type: 'text', text: 'On it.' })
    has(first.message.content[1], { type: 'tool_call', name: 'say', input: { message: 'hi' } })
    const firstCall = first.message.content[1] as { id: string }

    const second = await q.client.generate(ask([HELLO, first.message, user(toolResult(firstCall.id, 'said'), 'Steve joined')]))
    assert.equal(second.message.content.length, 1, 'the second call of the same model message comes alone')
    has(second, { stopReason: 'tool_use', sameStep: true, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 } })
    has(second.message.content[0], { type: 'tool_call', name: 'go_to', input: { x: 3 } })
    const secondCall = second.message.content[0] as { id: string }

    const third = await q.client.generate(ask([HELLO, first.message, user(toolResult(firstCall.id, 'said'), 'Steve joined'), second.message, user(toolResult(secondCall.id, 'no path', { isError: true }))]))
    assert.deepEqual(third.message.content, [{ type: 'text', text: 'done' }])
    has(third, { stopReason: 'end' })
    assert.equal(q.running().length, 1, 'one process for the whole turn')
    assert.deepEqual(q.log(0).flatMap((entry) => (entry.answer ? [entry.answer] : [])), [
      { content: [{ type: 'text', text: 'said' }, { type: 'text', text: '[user]\nSteve joined' }] },
      { content: [{ type: 'text', text: 'no path' }], isError: true },
    ])
    await gone(q.running, 0)
    assert.equal(existsSync(q.dirs[0]!), false, 'the session directory is removed')
  })

  it('runs as an agent that is the system prompt alone, with exactly the tools of the request shown from the start and its own commands, files and web access refused', async () => {
    const q = fakeAntigravity([[[{ call: { name: 'say', args: {} } }]]])
    const first = await q.client.generate(ask([HELLO], { deferredTools: [{ name: 'dig_blocks', description: 'Dig', inputSchema: { type: 'object', properties: {} } }] }))
    has(first, { stopReason: 'tool_use' })
    const log = q.log(0)
    const started = log[0]!.started!
    assert.equal(started.agent, `---\nname: aiplayer\ndescription: A player in the game.\ntools: []\nexcludeDefaultComponents: true\nmainAgent: true\nsubagent: false\n---\nBe a bot.\n\n${REPLAY_NOTE}\n`)
    assert.deepEqual(started.args.slice(0, 9), ['--agent', 'aiplayer', '--model', 'gemini-test-low', '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands'])
    const settings = JSON.parse(started.args[10]!) as { trustedWorkspaces: string[]; permissions: { allow: string[]; deny: string[] } }
    assert.deepEqual(settings.trustedWorkspaces, [q.dirs[0]])
    assert.deepEqual(settings.permissions, { allow: ['mcp(brain/*)'], deny: ['command(*)', 'write_file(*)', 'read_file(*)', 'read_url(*)', 'execute_url(*)'] })
    const server = started.config!.mcpServers.brain
    assert.match(server.serverUrl, /^http:\/\/127\.0\.0\.1:\d+\/mcp\/[0-9a-f-]+$/)
    assert.match(server.headers.Authorization!, /^Bearer [0-9a-f]{48}$/)
    assert.equal(server.timeoutSeconds, -1)
    assert.deepEqual(server.tools, { say: { eager: true }, go_to: { eager: true } })
    assert.deepEqual(log.find((entry) => entry.listed)?.listed, ['say', 'go_to'])
    assert.equal(log.find((entry) => entry.heard !== undefined)?.heard, 'hello')
    // Without the token the tool server answers nothing
    assert.equal((await fetch(server.serverUrl, { method: 'POST', body: '{}' })).status, 404)
  })

  it('keeps the plan as what pays: API-key and cloud project variables do not reach Antigravity', async () => {
    process.env.GEMINI_API_KEY = 'k'
    process.env.GOOGLE_CLOUD_PROJECT = 'p'
    onTestFinished(() => {
      delete process.env.GEMINI_API_KEY
      delete process.env.GOOGLE_CLOUD_PROJECT
    })
    const env = childEnv()
    assert.equal(env.GEMINI_API_KEY, undefined)
    assert.equal(env.GOOGLE_CLOUD_PROJECT, undefined)
    assert.equal(env.PATH, process.env.PATH)
    const q = fakeAntigravity([[[{ say: 'hi' }]]])
    await q.client.generate(ask([HELLO], { tools: [] }))
    assert.deepEqual(q.log(0)[0]!.started!.env, { GEMINI_API_KEY: null })
    assert.equal(q.log(0)[0]!.started!.config, undefined, 'no tool server without tools')
    assert.equal(q.log(0)[0]!.started!.agent.endsWith('---\nBe a bot.\n'), true, 'no note about tools either')
  })

  it('rests after a turn of a lasting conversation and takes its next message in the same process', async () => {
    const q = fakeAntigravity([[[{ say: 'hi' }], [{ say: 'fine' }]]])
    const first = await q.client.generate(ask([HELLO], { lasting: true }))
    assert.deepEqual(first.message.content, [{ type: 'text', text: 'hi' }])
    assert.deepEqual(q.running(), [true], 'the session rests')
    const second = await q.client.generate(ask([HELLO, first.message, user('how are you?')], { lasting: true }))
    assert.deepEqual(second.message.content, [{ type: 'text', text: 'fine' }])
    assert.deepEqual(q.log(0).flatMap((entry) => (entry.heard !== undefined ? [entry.heard] : [])), ['hello', 'how are you?'])
    assert.equal(q.running().length, 1)
  })

  it('starts a fresh session with the conversation replayed as text when no session holds it', async () => {
    const q = fakeAntigravity([[[{ say: 'went' }]]])
    const messages: Message[] = [HELLO, assistant('On it.', toolCall('c1', 'go_to', { x: 1 })), user(toolResult('c1', 'arrived'))]
    const result = await q.client.generate(ask(messages))
    assert.deepEqual(result.message.content, [{ type: 'text', text: 'went' }])
    const heard = q.log(0).find((entry) => entry.heard !== undefined)!.heard!
    assert.equal(heard, promptText(messages))
    assert.equal(heard, '[user]\nhello\n\n[assistant]\nOn it.\n<tool_call tool="mcp_brain_go_to" id="c1">{"x":1}</tool_call>\n\n[user]\n<tool_result tool="mcp_brain_go_to" id="c1">\narrived\n</tool_result>')
    await gone(q.running, 0)
  })

  it('ends the process when the turn is stopped while the session waits for a result', async () => {
    const q = fakeAntigravity([[[{ call: { name: 'say', args: {} } }]]])
    const turn = new AbortController()
    const first = await q.client.generate(ask([HELLO], { signal: turn.signal }))
    has(first, { stopReason: 'tool_use' })
    assert.deepEqual(q.running(), [true])
    turn.abort()
    await gone(q.running, 0)
    assert.equal(existsSync(q.dirs[0]!), false)
  })

  it('reports what Antigravity said went wrong, by kind', async () => {
    const quota = fakeAntigravity([[[{ fail: 'You have exhausted your quota for this model' }]]])
    await fails(quota.client.generate(ask()), { kind: 'rate_limit', retryable: false }, /Antigravity: You have exhausted your quota/)
    const died = fakeAntigravity([[[{ exit: 3 }]]])
    await fails(died.client.generate(ask()), { kind: 'server' }, /agy ended before the model finished its reply \(exit 3\)/)
    has(classifyAntigravityError('Authentication required'), { kind: 'auth' })
    has(classifyAntigravityError('model x is not recognized as a known model or custom model in settings'), { kind: 'bad_request' })
    assert.match(classifyAntigravityError('spawn agy ENOENT').message, /agy executable was not found.*agy login.*AIPLAYER_ANTIGRAVITY_PATH/)
    const missing = createClient(CONFIG, { retry: false, antigravitySpawn: (_c, args, options) => spawn('/nonexistent/agy', args, { ...options, stdio: 'pipe' }) })
    await fails(missing.generate(ask()), { kind: 'bad_request' }, /agy executable was not found/)
  })

  it('reads the list of models agy prints and is a provider without address or key', () => {
    assert.deepEqual(parseModels('Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\n'), [
      { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
      { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
    ])
    const stored = sanitizeProvider({ id: 'agy', kind: 'antigravity', baseUrl: 'https://ignored.example', apiKey: 'ignored', models: [{ id: 'm', name: 'gemini-4-neon-high' }] })
    has(stored, { kind: 'antigravity', baseUrl: '' })
  })

  it('reconciles silent tool-step tokens from cumulative result.usage without double-counting or inflating single-step context calibration', async () => {
    const q = fakeAntigravity([
      [
        [
          // Silent tool call (no agent_response step before the tool): usage arrives only in cumulative result.usage
          { call: { name: 'say', args: { message: 'one' } } },
          { say: 'done', usage: { input_tokens: 400, output_tokens: 30, cache_read_tokens: 20_000 } },
          // Cumulative session usage includes both the silent tool step (200 + 19_000) and the final step (400 + 20_000)
          { resultUsage: { input_tokens: 600, output_tokens: 80, cache_read_tokens: 39_000 } },
        ],
        [
          // Second turn in the same resting session: cumulative result.usage spans both turns
          { say: 'next', usage: { input_tokens: 300, output_tokens: 12, cache_read_tokens: 20_500 } },
          { resultUsage: { input_tokens: 900, output_tokens: 92, cache_read_tokens: 59_500 } },
        ],
      ],
    ])
    const first = await q.client.generate(ask([HELLO], { lasting: true }))
    has(first, { stopReason: 'tool_use', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 } })
    const call = first.message.content[0] as { id: string }

    const second = await q.client.generate(ask([HELLO, first.message, user(toolResult(call.id, 'ok'))], { lasting: true }))
    assert.deepEqual(second.usage, {
      inputTokens: 39_600,
      outputTokens: 80,
      cacheReadTokens: 39_000,
      contextInputTokens: 20_400,
    })

    const third = await q.client.generate(ask([HELLO, first.message, user(toolResult(call.id, 'ok')), second.message, user('again')], { lasting: true }))
    assert.deepEqual(third.usage, {
      inputTokens: 20_800,
      outputTokens: 12,
      cacheReadTokens: 20_500,
    })
  })

  it('resumes a session when sameStep tool calls are folded into one assistant/user pair, without re-sending arrived user text or double-counting usage calls', async () => {
    const usageRecords: unknown[] = []
    const dir = mkdtempSync(path.join(tmpdir(), 'aiplayer-agy-fold-'))
    const children: ReturnType<typeof spawn>[] = []
    const dirs: string[] = []
    const scripts: Step[][][] = [
      [
        [
          { say: 'Checking three.' },
          { call: { name: 'say', args: { message: 'a' } } },
          { call: { name: 'go_to', args: { x: 1 } } },
          { call: { name: 'go_to', args: { x: 2 } } },
          { say: 'All three done.' },
        ],
        [{ say: 'Second turn ok.' }],
      ],
    ]
    const run: SpawnFn = (_command, args, options) => {
      const n = children.length
      writeFileSync(path.join(dir, `script-${n}.json`), JSON.stringify(scripts[n] ?? []))
      const child = spawn(process.execPath, [FIXTURE, ...args], {
        cwd: options.cwd,
        env: { ...options.env, FAKE_AGY_SCRIPT: path.join(dir, `script-${n}.json`), FAKE_AGY_LOG: path.join(dir, `log-${n}.jsonl`) },
        stdio: 'pipe',
      })
      children.push(child)
      dirs.push(options.cwd)
      return child
    }
    onTestFinished(() => {
      for (const child of children) child.kill()
      for (const session of dirs) rmSync(session, { recursive: true, force: true })
      rmSync(dir, { recursive: true, force: true })
    })
    const client = createClient(CONFIG, { retry: false, antigravitySpawn: run, onUsage: (r) => usageRecords.push(r) })
    assert.equal(client.mayContinueStep, true)

    const history: Message[] = [HELLO]
    const r1 = await client.generate(ask(history, { lasting: true }))
    assert.equal(r1.sameStep, undefined)
    const c1 = (r1.message.content[1] as { id: string }).id
    history.push(r1.message, user(toolResult(c1, 'res-a'), 'Steve joined'))

    const r2 = await client.generate(ask(history, { lasting: true }))
    assert.equal(r2.sameStep, true)
    const c2 = (r2.message.content[0] as { id: string }).id
    appendToStepMessages(history, r2.message.content, [toolResult(c2, 'res-b')])

    const r3 = await client.generate(ask(history, { lasting: true }))
    assert.equal(r3.sameStep, true)
    const c3 = (r3.message.content[0] as { id: string }).id
    appendToStepMessages(history, r3.message.content, [toolResult(c3, 'res-c')])
    // A second arrival happens during the third tool call
    ;(history.at(-1) as { content: unknown[] }).content.push({ type: 'text', text: 'Alex joined' })

    const r4 = await client.generate(ask(history, { lasting: true }))
    assert.equal(r4.sameStep, undefined)
    assert.deepEqual(r4.message.content, [{ type: 'text', text: 'All three done.' }])
    history.push(r4.message, user('what next?'))

    const r5 = await client.generate(ask(history, { lasting: true }))
    assert.deepEqual(r5.message.content, [{ type: 'text', text: 'Second turn ok.' }])
    assert.equal(children.length, 1, 'kept the same agy process across folded tool calls and the resting turn')

    const entries: Entry[] = readFileSync(path.join(dir, 'log-0.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Entry)
    assert.deepEqual(
      entries.flatMap((e) => (e.answer ? [e.answer] : [])),
      [
        { content: [{ type: 'text', text: 'res-a' }, { type: 'text', text: '[user]\nSteve joined' }] },
        { content: [{ type: 'text', text: 'res-b' }] },
        { content: [{ type: 'text', text: 'res-c' }, { type: 'text', text: '[user]\nAlex joined' }] },
      ],
      'each arrived user note was forwarded once, on the sub-call it followed',
    )
    assert.equal(usageRecords.length, 3, 'only the 3 real model generations were metered (not the 2 sameStep continuations)')
  })
})
