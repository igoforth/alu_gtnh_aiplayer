// The wire format of OpenAI's Responses API (POST /v1/responses), as a request built from the brain's messages and a
// reply collected from the event stream. Used by the ChatGPT plan adapter (chatgpt.ts); nothing here knows who is
// signed in.
//
// The request carries the whole conversation each time (`store: false`, no `previous_response_id`): the system prompt
// as `instructions`, and `input` as a list of items:
//   a user's text and images      { role: 'user', content: [{ type: 'input_text' }, { type: 'input_image' }] }
//   the model's text              { role: 'assistant', content: '…' }
//   a tool call                   { type: 'function_call', call_id, name, arguments }
//   a tool's result               { type: 'function_call_output', call_id, output }   (output is a list when it has
//                                 pictures: the API takes images in a function's output)
//   the model's reasoning         the item as it came, with its encrypted_content, so that the model goes on thinking
//                                 from it after a tool call
//
// Tools found by search: `tools` is the request's list as it is, and deferredTools are not sent; a found tool is run
// through use_tool. The Responses API has deferred functions and a tool_search tool of its own (gpt-5.4 and later,
// developers.openai.com/api/docs/guides/tools-tool-search, read 2026-12-23), with its own items in the conversation
// (tool_search_call, tool_search_output). Whether the plan route takes them is not documented, and it cannot be tried
// without a sign-in, so they are not used.
//
// The reply is read from the stream itself: `response.output_item.done` in output order, with
// `response.output_text.done` and `response.function_call_arguments.done` standing in for an item the stream never
// finished that way. `response.completed` gives the usage and the model; its `output` can be empty on the plan route
// and is only used when the stream carried no items.

import { asNumber, asRecord, asText } from './http.ts'
import { normalizeMessages, toolCall } from './messages.ts'
import type { AssistantPart, GenerateRequest, ImageAttachment, OpaquePart, StopReason, ToolResultPart, ToolSpec, Usage } from './types.ts'

type Item = Record<string, unknown>

export interface ResponsesBodyOptions {
  model: string
  /** Which adapter's OpaqueParts are this API's own items (reasoning, a message's phase) and go back as they came. */
  opaqueProvider: string
  /** Sends reasoning items back; without it they are dropped and the model starts each request without them. */
  replayReasoning: boolean
  /** How hard the model thinks; undefined leaves it to the model. */
  effort?: string | undefined
  /** Puts the tools in one namespace of this name and description, for a route that takes no top-level function tools. */
  namespace?: { name: string; description: string } | undefined
  /** Routes requests that share a prefix to where it is cached. */
  cacheKey?: string | undefined
  extraBody?: Record<string, unknown> | undefined
}

function imageItem(image: ImageAttachment): Item {
  return { type: 'input_image', image_url: `data:${image.mediaType};base64,${image.data}` }
}

function resultItem({ toolCallId, content, images = [], isError }: ToolResultPart): Item {
  const text = isError ? `ERROR: ${content}` : content
  return { type: 'function_call_output', call_id: toolCallId, output: images.length > 0 ? [{ type: 'input_text', text }, ...images.map(imageItem)] : text }
}

function functionTool(tool: ToolSpec): Item {
  // strict is on by default in this API and wants every property required and no additional ones; the brain's
  // schemas are ordinary JSON Schema
  return { type: 'function', name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false }
}

function isReasoning(part: OpaquePart): boolean {
  return asRecord(part.data)?.type === 'reasoning'
}

/** The phase a message item came with, kept beside its text so that it goes back with it. */
function phaseOf(part: OpaquePart): string | undefined {
  const data = asRecord(part.data)
  return data?.type === 'message_phase' && typeof data.phase === 'string' ? data.phase : undefined
}

/** A commentary-phase message item: treated like thinking (opaque, not visible reply text) and replayed as it came. */
function isCommentary(part: OpaquePart): boolean {
  const data = asRecord(part.data)
  return data?.role === 'assistant' && data?.phase === 'commentary' && typeof data.content === 'string'
}

export function buildResponsesBody(req: GenerateRequest, opts: ResponsesBodyOptions): Record<string, unknown> {
  const input: Item[] = []
  const messages = normalizeMessages(req.messages, {
    keepOpaque: (p) => p.provider === opts.opaqueProvider && (isReasoning(p) ? opts.replayReasoning : phaseOf(p) !== undefined || isCommentary(p)),
  })
  for (const m of messages) {
    if (m.role === 'assistant') {
      let phase: string | undefined
      for (const p of m.content) {
        if (p.type === 'opaque') {
          const marked = phaseOf(p)
          if (marked !== undefined) phase = marked
          else input.push(p.data as Item)
        } else if (p.type === 'text') {
          input.push({ role: 'assistant', content: p.text, ...(phase !== undefined ? { phase } : {}) })
          phase = undefined
        } else {
          input.push({
            type: 'function_call',
            call_id: p.id,
            name: p.name,
            ...(opts.namespace ? { namespace: opts.namespace.name } : {}),
            // A call whose arguments weren't valid JSON to begin with gets an empty object on replay
            arguments: p.invalid ? '{}' : JSON.stringify(p.input ?? {}),
          })
        }
      }
    } else {
      input.push(...m.content.filter((p) => p.type === 'tool_result').map(resultItem))
      const content = m.content.flatMap((p) => (p.type === 'text' ? [{ type: 'input_text', text: p.text }] : p.type === 'image' ? [imageItem(p.image)] : []))
      if (content.length > 0) input.push({ role: 'user', content })
    }
  }

  const body: Record<string, unknown> = { model: opts.model, input }
  if (req.system.trim().length > 0) body.instructions = req.system
  if (req.tools.length > 0) {
    const tools = req.tools.map(functionTool)
    body.tools = opts.namespace ? [{ type: 'namespace', name: opts.namespace.name, description: opts.namespace.description, tools }] : tools
  }
  if (opts.effort !== undefined) body.reasoning = { effort: opts.effort }
  if (opts.cacheKey !== undefined) body.prompt_cache_key = opts.cacheKey
  return { ...body, ...(opts.extraBody ?? {}), store: false, stream: true }
}

/** Whether a request body carries reasoning items (to ask again without them when the API refuses them). */
export function hasReasoningItems(body: Record<string, unknown>): boolean {
  return Array.isArray(body.input) && body.input.some((item) => asRecord(item)?.type === 'reasoning')
}

export function withoutReasoningItems(body: Record<string, unknown>): Record<string, unknown> {
  return { ...body, input: (body.input as unknown[]).filter((item) => asRecord(item)?.type !== 'reasoning') }
}

/** How a stream ended, when it did not complete. */
export type ResponsesEnding =
  | { type: 'failed'; code: string; message: string }
  | { type: 'incomplete'; reason: string }

/** The output items as the stream delivers them, by output index. */
export class ResponsesStream {
  private readonly done = new Map<number, Item>()
  private readonly texts = new Map<number, string>()
  private readonly calls = new Map<number, string>()
  /** A tool call as the stream opened it: its name and call id, for one the stream never finishes as an item. */
  private readonly opened = new Map<number, Item>()
  /** The `response` of response.completed (or of response.incomplete). */
  completed: Item | undefined
  ending: ResponsesEnding | undefined

  take(event: Record<string, unknown>): void {
    const type = event.type
    if (type === 'response.completed') {
      this.completed = asRecord(event.response) ?? {}
      return
    }
    if (type === 'response.incomplete') {
      this.completed = asRecord(event.response) ?? {}
      this.ending = { type: 'incomplete', reason: asText(asRecord(this.completed.incomplete_details)?.reason) || 'unknown' }
      return
    }
    if (type === 'response.failed') {
      const error = asRecord(asRecord(event.response)?.error)
      this.ending = { type: 'failed', code: asText(error?.code) || 'unknown_error', message: asText(error?.message) || 'the response failed' }
      return
    }
    if (type === 'error') {
      // Either flat ({type:'error', code, message}) or wrapped ({type:'error', error:{code, message}})
      const error = asRecord(event.error) ?? event
      this.ending = { type: 'failed', code: asText(error.code) || 'stream_error', message: asText(error.message) || 'the stream reported an error' }
      return
    }
    const index = event.output_index
    if (typeof index !== 'number') return
    const item = asRecord(event.item)
    if (type === 'response.output_item.done' && item) this.done.set(index, item)
    else if (type === 'response.output_text.done' && typeof event.text === 'string') this.texts.set(index, (this.texts.get(index) ?? '') + event.text)
    else if (type === 'response.function_call_arguments.done' && typeof event.arguments === 'string') this.calls.set(index, event.arguments)
    else if (type === 'response.output_item.added' && item && item.type === 'function_call') this.opened.set(index, item)
  }

  /** The items in output order: from the stream, or from response.completed when the stream carried none. */
  items(): { items: Item[]; from: 'stream' | 'completed' } {
    const indexes = [...new Set([...this.done.keys(), ...this.texts.keys(), ...this.calls.keys()])].sort((a, b) => a - b)
    if (indexes.length === 0) {
      const output = Array.isArray(this.completed?.output) ? this.completed.output.map(asRecord).filter((item): item is Item => item !== undefined) : []
      return { items: output, from: 'completed' }
    }
    const items = indexes.map((index): Item => {
      const finished = this.done.get(index)
      if (finished) return finished
      const args = this.calls.get(index)
      if (args !== undefined) return { ...(this.opened.get(index) ?? {}), type: 'function_call', arguments: args }
      return { type: 'message', content: [{ type: 'output_text', text: this.texts.get(index) ?? '' }] }
    })
    return { items, from: 'stream' }
  }
}

/**
 * The token counts: the top-level fields when the response has them, else the sum of the per-item attribution the
 * plan route reports (usage.attribution.items). input_tokens includes the cached ones, as Usage wants.
 */
export function responsesUsage(completed: Item | undefined): Usage {
  const usage = asRecord(completed?.usage)
  if (!usage) return { inputTokens: 0, outputTokens: 0 }
  if (typeof usage.input_tokens === 'number' || typeof usage.output_tokens === 'number') {
    const out: Usage = { inputTokens: asNumber(usage.input_tokens), outputTokens: asNumber(usage.output_tokens) }
    const cached = asRecord(usage.input_tokens_details)?.cached_tokens
    if (typeof cached === 'number') out.cacheReadTokens = cached
    return out
  }
  const attributed = asRecord(asRecord(usage.attribution)?.items)
  const out: Usage = { inputTokens: 0, outputTokens: 0 }
  let cached: number | undefined
  for (const entry of Object.values(attributed ?? {})) {
    const item = asRecord(entry)
    if (!item) continue
    out.inputTokens += asNumber(item.input_tokens)
    out.outputTokens += asNumber(item.output_tokens)
    if (typeof item.cached_tokens === 'number') cached = (cached ?? 0) + item.cached_tokens
  }
  if (cached !== undefined) out.cacheReadTokens = cached
  return out
}

export interface ResponsesReply {
  content: AssistantPart[]
  stopReason: StopReason
}

/**
 * The output items as the brain's message parts. Reasoning items and a message's phase are kept as they came; what
 * the model declined to answer is given as its text.
 */
export function parseResponsesOutput(items: readonly Item[], opaqueProvider: string, ending: ResponsesEnding | undefined): ResponsesReply {
  const content: AssistantPart[] = []
  let calls = 0
  items.forEach((item, index) => {
    if (item.type === 'reasoning') {
      // Only an item that can be given back: without its encrypted content the API would look it up and not find it
      if (asText(item.encrypted_content)) content.push({ type: 'opaque', provider: opaqueProvider, data: item })
      return
    }
    if (item.type === 'message') {
      const parts = Array.isArray(item.content) ? item.content : []
      let said = ''
      for (const raw of parts) {
        const part = asRecord(raw)
        if (part?.type === 'output_text') said += asText(part.text)
        else if (part?.type === 'refusal') said += asText(part.refusal)
      }
      if (said.length === 0) return
      if (item.phase === 'commentary') {
        content.push({ type: 'opaque', provider: opaqueProvider, data: { role: 'assistant', content: said, phase: 'commentary' } })
        return
      }
      if (typeof item.phase === 'string') content.push({ type: 'opaque', provider: opaqueProvider, data: { type: 'message_phase', phase: item.phase } })
      content.push({ type: 'text', text: said })
      return
    }
    if (item.type !== 'function_call' || typeof item.name !== 'string') return
    calls++
    const id = asText(item.call_id) || `call_${index}_${Date.now().toString(36)}`
    content.push(toolCall(id, item.name, asText(item.arguments)))
  })
  const stopReason: StopReason = ending?.type === 'incomplete' ? (ending.reason === 'max_output_tokens' ? 'max_tokens' : 'other') : calls > 0 ? 'tool_use' : 'end'
  return { content, stopReason }
}
