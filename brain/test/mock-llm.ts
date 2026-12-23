// Mock model service: speaks both the OpenAI chat completions and the Anthropic messages wire format and answers by
// script.
//   OpenAI-compatible:    baseUrl = http://127.0.0.1:<port>/v1   → POST /v1/chat/completions
//   Anthropic-compatible: baseUrl = http://127.0.0.1:<port>      → POST /v1/messages
// It also runs on its own (npm run mock-llm -- [--port 25601]) and then answers by a set of very simple fixed rules,
// only for looking at the panel by hand.

import http from 'node:http'
import { MOCK_LLM_DEFAULT_PORT, checkMockPort } from './ports.ts'

export interface MockToolCall {
  name: string
  input?: unknown
  id?: string
  /** OpenAI: sets function.arguments to exactly this string (for simulating broken JSON). */
  rawArguments?: string
}

export interface MockReply {
  text?: string
  toolCalls?: MockToolCall[]
  /** Anthropic: the thinking block at the very front; OpenAI: becomes reasoning_content. */
  thinking?: { thinking: string; signature: string }
  /** Anthropic: the data of a redacted_thinking block. */
  redactedThinking?: string
  /** Overrides the stop reason (OpenAI's finish_reason / Anthropic's stop_reason). */
  stop?: string
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
  /** Returns an error with this HTTP status. */
  status?: number
  errorType?: string
  errorMessage?: string
  headers?: Record<string, string>
  delayMs?: number
  /** Never answers until the other side disconnects. */
  hang?: boolean
  /** Used as the response body as it is (for simulating a service that doesn't follow the format). */
  rawBody?: string
}

export interface RecordedLlmRequest {
  api: 'openai' | 'anthropic'
  /** When the request arrived (epoch ms). */
  at: number
  path: string
  headers: http.IncomingHttpHeaders
  /** The request body, any JSON. */
  body: any
}

export type Responder = (req: RecordedLlmRequest) => MockReply

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']

/**
 * Whether an image's content is right: the base64 decodes and the file header matches the type it claims. The real
 * APIs answer 400 when it doesn't ("Could not process image").
 */
function checkImage(mediaType: unknown, data: unknown): string | undefined {
  if (typeof mediaType !== 'string' || !IMAGE_TYPES.includes(mediaType)) return `unsupported image media type ${String(mediaType)}`
  if (typeof data !== 'string' || data.length === 0 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return 'image data is not valid base64'
  const bytes = Buffer.from(data, 'base64')
  const png = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8
  if ((mediaType === 'image/png' && !png) || (mediaType === 'image/jpeg' && !jpeg)) return 'Could not process image'
  return undefined
}

const DATA_URL = /^data:([a-z]+\/[a-z0-9.+-]+);base64,(.*)$/s

/**
 * The content of an OpenAI message: a string or an array of parts (text, images). Only user messages can have images.
 */
function checkOpenAiContent(m: any, i: number): string | undefined {
  if (!Array.isArray(m.content)) return undefined
  if (m.content.length === 0) return `messages.${i}: content must not be an empty array`
  for (const part of m.content) {
    if (part?.type === 'text') {
      if (typeof part.text !== 'string' || part.text.length === 0) return `messages.${i}: text content parts must not be empty`
    } else if (part?.type === 'image_url') {
      if (m.role !== 'user') return `messages.${i}: image_url content parts are only allowed in messages with the user role`
      const url = part.image_url?.url
      const data = typeof url === 'string' ? DATA_URL.exec(url) : null
      if (!data) return `messages.${i}: image_url.url must be a data URL (this mock does not fetch remote images)`
      const bad = checkImage(data[1], data[2])
      if (bad) return `messages.${i}: ${bad}`
    } else {
      return `messages.${i}: unknown content part type ${String(part?.type)}`
    }
  }
  return undefined
}

/** An Anthropic image block. */
function checkAnthropicImage(block: any, where: string): string | undefined {
  const source = block.source
  if (source?.type !== 'base64') return `${where}: image.source.type must be base64 (this mock does not fetch remote images)`
  const bad = checkImage(source.media_type, source.data)
  return bad ? `${where}: ${bad}` : undefined
}

/** All images in a request (in both wire formats): type and file content. */
export function imagesInRequest(req: RecordedLlmRequest): { mediaType: string; bytes: Buffer }[] {
  const out: { mediaType: string; bytes: Buffer }[] = []
  const messages: any[] = Array.isArray(req.body?.messages) ? req.body.messages : []
  const anthropic = (block: any): void => {
    if (block?.type === 'image' && block.source?.type === 'base64') out.push({ mediaType: block.source.media_type, bytes: Buffer.from(block.source.data, 'base64') })
    if (block?.type === 'tool_result' && Array.isArray(block.content)) block.content.forEach(anthropic)
  }
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue
    for (const part of m.content) {
      if (req.api === 'anthropic') anthropic(part)
      else if (part?.type === 'image_url') {
        const data = DATA_URL.exec(part.image_url?.url ?? '')
        if (data) out.push({ mediaType: data[1]!, bytes: Buffer.from(data[2]!, 'base64') })
      }
    }
  }
  return out
}

/**
 * Checks the message format of a request as the real APIs do; returns the reason when it isn't valid (a real API
 * would answer 400).
 * Only checks what makes the real APIs refuse a request: the order of roles, the pairing of tool calls and results,
 * empty content.
 */
export function validateRequest(api: 'openai' | 'anthropic', body: any): string | undefined {
  const messages: any[] = Array.isArray(body?.messages) ? body.messages : []
  if (typeof body?.model !== 'string' || body.model.length === 0) return 'model is required'
  if (messages.length === 0) return 'messages must not be empty'

  if (api === 'anthropic') {
    if (typeof body.max_tokens !== 'number') return 'max_tokens is required'
    if (messages[0].role !== 'user') return 'first message must use the user role'
    let pending: string[] = []
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]
      if (i > 0 && messages[i - 1].role === m.role) return `messages.${i}: roles must alternate between user and assistant`
      const blocks: any[] = Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }]
      if (blocks.length === 0) return `messages.${i}: content must not be empty`
      for (const b of blocks) if (b.type === 'text' && (typeof b.text !== 'string' || b.text.trim().length === 0)) return `messages.${i}: text content blocks must contain non-whitespace text`
      for (const b of blocks) {
        if (b.type === 'image') {
          if (m.role !== 'user') return `messages.${i}: image blocks are only allowed in user messages`
          const bad = checkAnthropicImage(b, `messages.${i}`)
          if (bad) return bad
        }
        // The content of tool_result: a string or an array of text and image blocks
        if (b.type === 'tool_result' && Array.isArray(b.content)) {
          for (const inner of b.content) {
            if (inner?.type === 'text') {
              if (typeof inner.text !== 'string' || inner.text.trim().length === 0) return `messages.${i}: text blocks in a tool_result must contain non-whitespace text`
            } else if (inner?.type === 'image') {
              const bad = checkAnthropicImage(inner, `messages.${i}.tool_result`)
              if (bad) return bad
            } else if (inner?.type === 'tool_reference') {
              // The tool search: a reference is expanded into a definition of the request, normally a deferred one
              const defined = Array.isArray(body.tools) && body.tools.some((tool: { name?: unknown }) => tool?.name === inner.tool_name)
              if (!defined) return `Tool reference '${String(inner.tool_name)}' not found in available tools`
            } else {
              return `messages.${i}: a tool_result may only contain text, image and tool_reference blocks`
            }
          }
        }
      }
      if (m.role === 'assistant') {
        if (pending.length > 0) return `messages.${i}: tool_use ids ${pending.join(', ')} were not followed by tool_result blocks`
        pending = blocks.filter((b) => b.type === 'tool_use').map((b) => b.id)
      } else {
        const results = blocks.filter((b) => b.type === 'tool_result')
        for (const r of results) if (!pending.includes(r.tool_use_id)) return `messages.${i}: unexpected tool_use_id ${r.tool_use_id} in tool_result; no matching tool_use in the previous message`
        const missing = pending.filter((id) => !results.some((r) => r.tool_use_id === id))
        if (missing.length > 0) return `messages.${i}: tool_use ids ${missing.join(', ')} were found without tool_result blocks immediately after`
        // tool_result has to come first in the message
        const firstOther = blocks.findIndex((b) => b.type !== 'tool_result')
        if (firstOther !== -1 && blocks.slice(firstOther).some((b) => b.type === 'tool_result')) return `messages.${i}: tool_result blocks must come first in the user message`
        pending = []
      }
    }
    return undefined
  }

  let pending: string[] = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    const badContent = checkOpenAiContent(m, i)
    if (badContent) return badContent
    if (m.role === 'tool') {
      if (!pending.includes(m.tool_call_id)) return `messages.${i}: a tool message must follow an assistant message with a matching tool_call (${m.tool_call_id})`
      pending = pending.filter((id) => id !== m.tool_call_id)
      continue
    }
    if (pending.length > 0) return `messages.${i}: an assistant message with tool_calls must be followed by tool messages for ${pending.join(', ')}`
    if (m.role === 'assistant') {
      const calls: any[] = Array.isArray(m.tool_calls) ? m.tool_calls : []
      if (calls.length === 0 && (m.content === null || m.content === undefined || m.content === '')) return `messages.${i}: assistant message needs content or tool_calls`
      for (const c of calls) {
        if (typeof c.function?.arguments !== 'string') return `messages.${i}: tool call arguments must be a string`
        try {
          JSON.parse(c.function.arguments)
        } catch {
          return `messages.${i}: tool call arguments must be valid JSON`
        }
      }
      pending = calls.map((c) => c.id)
    } else if (m.role !== 'user' && m.role !== 'system' && m.role !== 'developer') {
      return `messages.${i}: unknown role ${String(m.role)}`
    }
  }
  if (pending.length > 0) return `tool_calls ${pending.join(', ')} were never answered by tool messages`
  return undefined
}

export class MockLlm {
  port = 0
  readonly requests: RecordedLlmRequest[] = []
  /** What to answer once the script is used up. By default a sentence of plain text. */
  fallback: Responder = () => ({ text: 'ok' })
  /** Refuses requests with a wrong format like the real APIs (400, without using up the script). On by default. */
  strict = true
  /** The requests that were refused, with the reason. */
  readonly rejected: { api: string; reason: string }[] = []
  /**
   * What the "list models" endpoint (GET …/models) answers: a list or an error. Both wire formats share it,
   * and whether the request has an anthropic-version header decides whose shape is returned.
   */
  modelList: { id: string; displayName?: string }[] | { status: number; message: string; rawBody?: string } = [{ id: 'gpt-mock' }, { id: 'claude-mock', displayName: 'Claude Mock' }]
  /** The "list models" requests received: path, query string and headers. */
  readonly modelListRequests: { path: string; query: string; headers: http.IncomingHttpHeaders }[] = []
  private readonly script: (MockReply | Responder)[] = []
  private server: http.Server | undefined
  private callId = 1

  get openaiBaseUrl(): string {
    return `http://127.0.0.1:${this.port}/v1`
  }

  get anthropicBaseUrl(): string {
    return `http://127.0.0.1:${this.port}`
  }

  /** Queues answers in order; each request uses up one. */
  enqueue(...replies: (MockReply | Responder)[]): this {
    this.script.push(...replies)
    return this
  }

  get remaining(): number {
    return this.script.length
  }

  /** Clears what is left of the script and returns how many entries were cleared. */
  clearScript(): number {
    return this.script.splice(0).length
  }

  start(port = 0): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => void this.handle(req, res))
      server.once('error', reject)
      server.listen(port, '127.0.0.1', () => {
        this.server = server
        this.port = (server.address() as { port: number }).port
        resolve(this.port)
      })
    })
  }

  stop(): Promise<void> {
    const server = this.server
    this.server = undefined
    return new Promise((resolve) => {
      if (!server) return resolve()
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const path = (req.url ?? '').split('?')[0] ?? ''
    if (req.method === 'GET' && path.endsWith('/models')) {
      this.listModels(req, res, path)
      return
    }
    const api = path.endsWith('/chat/completions') ? 'openai' : path.endsWith('/messages') ? 'anthropic' : undefined
    if (req.method !== 'POST' || !api) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `mock llm: no route ${req.method} ${path}` } }))
      return
    }
    let body: unknown = {}
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      /* left empty */
    }
    const record: RecordedLlmRequest = { api, at: Date.now(), path, headers: req.headers, body }
    this.requests.push(record)

    if (this.strict) {
      const reason = validateRequest(api, body)
      if (reason) {
        this.rejected.push({ api, reason })
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify(api === 'openai' ? { error: { message: reason, type: 'invalid_request_error', code: null } } : { type: 'error', error: { type: 'invalid_request_error', message: reason } }))
        return
      }
    }

    const next = this.script.shift() ?? this.fallback
    const reply = typeof next === 'function' ? next(record) : next
    if (reply.hang) return
    if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs))
    if (res.destroyed) return

    const headers = { 'content-type': 'application/json', ...(reply.headers ?? {}) }
    if (reply.rawBody !== undefined) {
      res.writeHead(reply.status ?? 200, headers)
      res.end(reply.rawBody)
      return
    }
    if (reply.status !== undefined && reply.status >= 300) {
      const message = reply.errorMessage ?? `mock error ${reply.status}`
      const payload =
        api === 'openai'
          ? { error: { message, type: reply.errorType ?? 'mock_error', code: reply.errorType ?? null } }
          : { type: 'error', error: { type: reply.errorType ?? 'api_error', message } }
      res.writeHead(reply.status, headers)
      res.end(JSON.stringify(payload))
      return
    }
    res.writeHead(200, headers)
    res.end(JSON.stringify(api === 'openai' ? this.openaiBody(record, reply) : this.anthropicBody(record, reply)))
  }

  /** GET …/models: OpenAI answers {object:'list', data:[{id}]}, Anthropic {data:[{id, display_name}], has_more}. */
  private listModels(req: http.IncomingMessage, res: http.ServerResponse, path: string): void {
    const anthropic = req.headers['anthropic-version'] !== undefined
    this.modelListRequests.push({ path, query: (req.url ?? '').split('?')[1] ?? '', headers: req.headers })
    const list = this.modelList
    if (!Array.isArray(list)) {
      res.writeHead(list.status, { 'content-type': 'application/json' })
      res.end(list.rawBody ?? JSON.stringify(anthropic ? { type: 'error', error: { type: 'not_found_error', message: list.message } } : { error: { message: list.message, type: 'invalid_request_error', code: null } }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify(
        anthropic
          ? { data: list.map((m) => ({ type: 'model', id: m.id, display_name: m.displayName ?? m.id, created_at: '2026-01-01T00:00:00Z' })), has_more: false, first_id: list[0]?.id ?? null, last_id: list.at(-1)?.id ?? null }
          : { object: 'list', data: list.map((m) => ({ id: m.id, object: 'model', created: 1_700_000_000, owned_by: 'mock' })) },
      ),
    )
  }

  private openaiBody(req: RecordedLlmRequest, reply: MockReply): unknown {
    const calls = (reply.toolCalls ?? []).map((c) => ({
      id: c.id ?? `call_${this.callId++}`,
      type: 'function',
      function: { name: c.name, arguments: c.rawArguments ?? JSON.stringify(c.input ?? {}) },
    }))
    const message: Record<string, unknown> = { role: 'assistant', content: reply.text ?? null }
    if (calls.length > 0) message.tool_calls = calls
    if (reply.thinking) message.reasoning_content = reply.thinking.thinking
    const u = reply.usage ?? {}
    return {
      id: 'chatcmpl-mock',
      object: 'chat.completion',
      model: req.body?.model ?? 'mock',
      choices: [{ index: 0, message, finish_reason: reply.stop ?? (calls.length > 0 ? 'tool_calls' : 'stop') }],
      usage: {
        prompt_tokens: u.input ?? 100,
        completion_tokens: u.output ?? 20,
        total_tokens: (u.input ?? 100) + (u.output ?? 20),
        ...(u.cacheRead !== undefined ? { prompt_tokens_details: { cached_tokens: u.cacheRead } } : {}),
      },
    }
  }

  private anthropicBody(req: RecordedLlmRequest, reply: MockReply): unknown {
    const content: unknown[] = []
    if (reply.thinking) content.push({ type: 'thinking', thinking: reply.thinking.thinking, signature: reply.thinking.signature })
    if (reply.redactedThinking !== undefined) content.push({ type: 'redacted_thinking', data: reply.redactedThinking })
    if (reply.text) content.push({ type: 'text', text: reply.text })
    for (const c of reply.toolCalls ?? []) {
      content.push({ type: 'tool_use', id: c.id ?? `toolu_${this.callId++}`, name: c.name, input: c.input ?? {} })
    }
    const u = reply.usage ?? {}
    return {
      id: 'msg_mock',
      type: 'message',
      role: 'assistant',
      model: req.body?.model ?? 'mock',
      content,
      stop_reason: reply.stop ?? ((reply.toolCalls ?? []).length > 0 ? 'tool_use' : 'end_turn'),
      stop_sequence: null,
      usage: {
        input_tokens: u.input ?? 100,
        output_tokens: u.output ?? 20,
        ...(u.cacheRead !== undefined ? { cache_read_input_tokens: u.cacheRead } : {}),
        ...(u.cacheWrite !== undefined ? { cache_creation_input_tokens: u.cacheWrite } : {}),
      },
    }
  }
}

// ── Running on its own: a set of fixed rules that pretends to be a model ──

/**
 * Takes the text of the last user message from a request and whether it has just received tool results, in both wire
 * formats.
 */
function lastUserTurn(req: RecordedLlmRequest): { text: string; afterTool: boolean } {
  const messages: any[] = Array.isArray(req.body?.messages) ? req.body.messages : []
  const last = messages[messages.length - 1]
  if (!last) return { text: '', afterTool: false }
  if (req.api === 'openai') {
    // When a tool result has images, they are in a user message right after it (with content in parts)
    if (Array.isArray(last.content)) {
      const text = last.content.filter((part: any) => part?.type === 'text').map((part: any) => part.text).join('\n')
      return { text, afterTool: messages[messages.length - 2]?.role === 'tool' }
    }
    return { text: typeof last.content === 'string' ? last.content : '', afterTool: last.role === 'tool' }
  }
  const blocks: any[] = Array.isArray(last.content) ? last.content : []
  return {
    text: blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n'),
    afterTool: blocks.some((b) => b.type === 'tool_result'),
  }
}

/** The system prompt of a request (in both wire formats). */
function systemOf(req: RecordedLlmRequest): string {
  if (req.api === 'anthropic') return typeof req.body?.system === 'string' ? req.body.system : JSON.stringify(req.body?.system ?? '')
  const first = (Array.isArray(req.body?.messages) ? req.body.messages : [])[0]
  return first && (first.role === 'system' || first.role === 'developer') ? (typeof first.content === 'string' ? first.content : JSON.stringify(first.content)) : ''
}

/** This request was sent by the talk line (its system prompt says "You are the talk line", in English or Chinese). */
export function isTalkLine(req: RecordedLlmRequest): boolean {
  return /# (?:You are the talk line|你是对话线)/.test(systemOf(req))
}

/**
 * The items under "For you to handle" (at the start, and those that arrived during the last step), without the
 * times. An item can have several lines.
 */
function thingsToHandle(text: string): string[] {
  const out: string[] = []
  for (const section of text.split(/\n\n(?=\[)/)) {
    if (!/^\[(?:For you to handle|需要你处理的事)/.test(section)) continue
    const body = section.slice(section.indexOf('\n') + 1)
    out.push(...body.split(/^\[(?:\d+\/\d+ |\d+月\d+日 )?\d\d:\d\d:\d\d\] /m).map((part) => part.trim()).filter((part) => part.length > 0))
  }
  return out
}

/**
 * A talk line that only relays (used in end-to-end scenarios of both lines whose subject is how the work line works):
 * someone speaks → handed to the work line unchanged (tell_worker) without a word; what the work line sends (reports,
 * questions, what it leaves when done, problems) → said to people.
 * With whisperTo it is whispered to that player, otherwise said in public chat with say (what the talk line writes
 * without calling a tool doesn't reach the game).
 */
export function talkRelay(opts: { whisperTo?: string } = {}): Responder {
  return (req) => {
    if (!Array.isArray(req.body?.tools) || req.body.tools.length === 0) return { text: 'pong' }
    const { text } = lastUserTurn(req)
    const toolCalls: MockToolCall[] = []
    for (const thing of thingsToHandle(text)) {
      // In both languages the bot can speak
      const fromWorker = /^(?:The work line reports|The work line asks \([^)]*\)|The work line has stopped \([^)]*\); it left this|Something went wrong with the work line \([^)]*\)): ([\s\S]*)$/.exec(thing)
        ?? /^干活线(?:汇报：|提问（[^）]*）：|停下来了（[^）]*），它留下的话：|出了状况（[^）]*）：)([\s\S]*)$/.exec(thing)
      const said = /^(?:\S+(?: \(another bot\))? says|\S+ whispers to you|Your owner says to you from the panel): ([^\n]*)/.exec(thing)
        ?? /^(?:\S+(?:（另一个 bot）)? 说：|\S+ 私聊你：|主人通过控制面板对你说：)([^\n]*)/.exec(thing)
      if (fromWorker) {
        if (opts.whisperTo !== undefined) toolCalls.push({ name: 'whisper', input: { player: opts.whisperTo, message: fromWorker[1]! } })
        else toolCalls.push({ name: 'say', input: { text: fromWorker[1]! } })
      } else if (said) {
        toolCalls.push({ name: 'tell_worker', input: { text: said[1]! } })
      }
    }
    return toolCalls.length > 0 ? { toolCalls } : {}
  }
}

/**
 * The fake model when run on its own: the talk line only relays; the work line knows the words for flatten, follow,
 * stop and look.
 */
export const demoResponder: Responder = (req) => {
  if (isTalkLine(req)) return talkRelay()(req)
  const { text, afterTool } = lastUserTurn(req)
  if (afterTool) return { text: '' }
  if (!Array.isArray(req.body?.tools) || req.body.tools.length === 0) return { text: 'pong' }
  const todo = text.split(/\[(?:Recent events|最近发生的事|Current state\]|当前状态\])/)[0] ?? ''
  if (/\) finished\.|完成了/.test(todo)) return { text: 'All done.' }
  if (/\) failed: |失败了/.test(todo)) return { text: 'That job did not work out, can you come and look?' }
  if (/flatten|平/i.test(todo)) {
    return {
      toolCalls: [
        { name: 'report', input: { text: 'OK, I will flatten the 8×8 under my feet to y=64.' } },
        { name: 'flatten_area', input: { x1: 6, z1: -8, x2: 13, z2: -1, y: 64 } },
      ],
    }
  }
  if (/follow|跟/i.test(todo)) return { toolCalls: [{ name: 'follow_player', input: { player: 'Steve' } }] }
  if (/stop|停/i.test(todo)) return { toolCalls: [{ name: 'cancel_task', input: {} }] }
  if (/look|看看|周围/i.test(todo)) return { toolCalls: [{ name: 'look_around', input: {} }] }
  return { text: 'I am a mock model and only know the words "flatten", "follow", "stop" and "look".' }
}

if (import.meta.main) {
  const i = process.argv.indexOf('--port')
  const llm = new MockLlm()
  llm.fallback = demoResponder
  const wantPort = Number(i !== -1 ? process.argv[i + 1] : (process.env.MOCK_LLM_PORT ?? MOCK_LLM_DEFAULT_PORT))
  checkMockPort(wantPort, 'the mock model service')
  const port = await llm.start(wantPort)
  console.log(`The mock model service listens on 127.0.0.1:${port}. Add it on the panel, under Settings, Models:`)
  console.log(`  OpenAI-compatible:    address ${llm.openaiBaseUrl}   any key, any model name`)
  console.log(`  Anthropic-compatible: address ${llm.anthropicBaseUrl}        any key, any model name`)
  console.log('It is not a model and only answers by a few fixed rules: the talk line only relays, and the work line knows flatten/follow/stop/look. Both lines can use it.')
  let printed = 0
  setInterval(() => {
    while (printed < llm.requests.length) {
      const r = llm.requests[printed++]!
      console.log(`received an ${r.api} request, model=${r.body?.model}, ${Array.isArray(r.body?.messages) ? r.body.messages.length : 0} messages`)
    }
  }, 300)
}
