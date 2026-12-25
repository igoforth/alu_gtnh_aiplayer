// i18n-domain: server (the adapter's label and option descriptions are shown in the panel's provider settings)
// OpenAI-compatible Chat Completions API: POST {baseUrl}/chat/completions
//
// Options (ProviderConfig.options):
//   maxTokensField   'max_tokens' (default) | 'max_completion_tokens'
//   systemRole       'system' (default) | 'developer'
//   replayReasoning  false (default) | true: whether fields such as reasoning_content in responses are sent back in
//   later requests
//
// Tools found by search: Chat Completions has no deferred tool definitions, so `tools` is the request's list as it
// is (the loaded tools, find_tools and use_tool) and deferredTools are not sent. The list never changes during a
// conversation: the prompt caches of OpenAI and DeepSeek match from the start of the prompt, where the tools are
// (developers.openai.com/api/docs/guides/prompt-caching, api-docs.deepseek.com/guides/kv_cache), and llama.cpp, vLLM
// and Ollama render the tools into the first system block of the chat template, so one added tool would have the
// whole prompt evaluated again (30 to 60 s for 20,000 tokens on a local card). A found tool is run through use_tool.
//
// Images: this API lets only user messages carry images (the content of a tool message can only be text). So images
// from tool results go into a user message right after them, each preceded by a sentence saying which tool result
// above it belongs to; the tool message keeps a sentence saying the image is in the next message.

import { LIST_MODELS_TIMEOUT_MS, asNumber, asRecord, asText, getJson, hollowAnswer, joinUrl, postJson, remoteModels, requestTimeoutMs } from './http.ts'
import { normalizeMessages, textOf, toolCall } from './messages.ts'
import { choice, toggle } from './options.ts'
import type {
  Adapter,
  AdapterDeps,
  AssistantPart,
  GenerateRequest,
  GenerateResult,
  ImageAttachment,
  LlmClient,
  ProviderConfig,
  RemoteModel,
  StopReason,
  Usage,
  UserPart,
} from './types.ts'
import { fields, isTrue, oneOf, withDefault } from '../fields.ts'
import { N_ } from '../i18n/index.ts'

export const OPENAI_CHAT_KIND = 'openai-chat'

/** Field names under which compatible APIs put the thinking process. Stored unchanged in an OpaquePart. */
const REASONING_FIELDS = ['reasoning_content', 'reasoning', 'reasoning_details'] as const

const readOptions = fields({
  maxTokensField: withDefault(oneOf('max_tokens', 'max_completion_tokens'), 'max_tokens'),
  systemRole: withDefault(oneOf('system', 'developer'), 'system'),
  replayReasoning: isTrue,
})

export function openAiEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '')
  return trimmed.endsWith('/chat/completions') ? trimmed : joinUrl(trimmed, '/chat/completions')
}

type WireMessage = Record<string, unknown>
type WirePart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }

function imagePart(image: ImageAttachment): WirePart {
  return { type: 'image_url', image_url: { url: `data:${image.mediaType};base64,${image.data}` } }
}

/** What the sentence after a tool result says of its pictures. */
const pictureNote = (count: number): string => (count === 0 ? '' : `\n[${count === 1 ? 'The picture is' : `The ${count} pictures are`} in the next message.]`)

/** A user message on the wire: a message per tool result, then one with the text and every picture. */
function userMessages(content: readonly UserPart[]): WireMessage[] {
  const results = content.filter((p) => p.type === 'tool_result').map((p) => ({ role: 'tool', tool_call_id: p.toolCallId, content: `${p.isError ? 'ERROR: ' : ''}${p.content}${pictureNote(p.images?.length ?? 0)}` }))
  const parts = content.flatMap((p): WirePart[] => {
    if (p.type === 'text') return [{ type: 'text', text: p.text }]
    if (p.type === 'image') return [imagePart(p.image)]
    return (p.images ?? []).flatMap((image) => [{ type: 'text', text: `[Picture from the tool result above: ${image.label}]` }, imagePart(image)])
  })
  // Without images it stays one piece of text; the multi-part form is used only with images
  const texts = parts.flatMap((part) => (part.type === 'text' ? [part.text] : []))
  const said = texts.length === parts.length ? texts.join('\n\n') : parts
  return parts.length > 0 ? [...results, { role: 'user', content: said }] : results
}

export function buildOpenAiBody(config: ProviderConfig, req: GenerateRequest): Record<string, unknown> {
  const options = readOptions(config.options)
  const wire: WireMessage[] = []
  if (req.system.trim().length > 0) wire.push({ role: options.systemRole, content: req.system })

  const messages = normalizeMessages(req.messages, {
    keepOpaque: (p) => options.replayReasoning && p.provider === OPENAI_CHAT_KIND,
  })
  for (const m of messages) {
    if (m.role === 'assistant') {
      const out: WireMessage = { role: 'assistant' }
      const text = textOf(m.content)
      const calls = m.content
        .filter((p) => p.type === 'tool_call')
        .map((p) => ({
          id: p.id,
          type: 'function',
          function: {
            name: p.name,
            // A call whose arguments weren't valid JSON to begin with gets an empty object on replay, so the API's
            // validation passes.
            arguments: p.invalid ? '{}' : JSON.stringify(p.input ?? {}),
          },
        }))
      out.content = text.length > 0 ? text : null
      if (calls.length > 0) out.tool_calls = calls
      for (const p of m.content) {
        if (p.type !== 'opaque') continue
        const data = asRecord(p.data)
        if (data) Object.assign(out, data)
      }
      if (out.content === null && calls.length === 0) continue
      wire.push(out)
    } else {
      wire.push(...userMessages(m.content))
    }
  }

  const body: Record<string, unknown> = { model: config.model, messages: wire }
  if (req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }))
  }
  const asked = req.maxOutputTokens ?? config.maxOutputTokens
  const maxTokens = req.minOutputTokens !== undefined ? Math.max(asked ?? 0, req.minOutputTokens) : asked
  if (maxTokens !== undefined) body[options.maxTokensField] = maxTokens
  const temperature = req.temperature ?? config.temperature
  if (temperature !== undefined) body.temperature = temperature
  return { ...body, ...(config.extraBody ?? {}) }
}

function contentToText(content: unknown): string {
  return Array.isArray(content) ? content.map((part) => asText(asRecord(part)?.text)).join('') : asText(content)
}

function mapFinishReason(reason: unknown, hasToolCalls: boolean): StopReason {
  if (reason === 'length') return 'max_tokens'
  // Some compatible services still report stop when there are tool calls, so go by whether there are any
  if (hasToolCalls) return 'tool_use'
  if (reason === 'stop') return 'end'
  return 'other'
}

export function parseOpenAiResponse(json: unknown, config: ProviderConfig): GenerateResult {
  const root = asRecord(json) ?? {}
  const choices = Array.isArray(root.choices) ? root.choices : []
  const choice = asRecord(choices[0])
  const msg = asRecord(choice?.message)
  if (!choice || !msg) throw hollowAnswer(json, 'choices')

  const content: AssistantPart[] = []
  const reasoning = Object.fromEntries(REASONING_FIELDS.map((field) => [field, msg[field]]).filter(([, value]) => value !== undefined && value !== null && value !== ''))
  if (Object.keys(reasoning).length > 0) content.push({ type: 'opaque', provider: OPENAI_CHAT_KIND, data: reasoning })

  const text = contentToText(msg.content)
  if (text.length > 0) content.push({ type: 'text', text })

  const rawCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
  let callCount = 0
  rawCalls.forEach((raw, index) => {
    const call = asRecord(raw)
    const fn = asRecord(call?.function)
    if (!call || !fn || typeof fn.name !== 'string') return
    callCount++
    const id = asText(call.id) || `call_${index}_${Date.now().toString(36)}`
    const args = fn.arguments
    // A few compatible services give an object directly
    if (typeof args === 'object' && args !== null) content.push({ type: 'tool_call', id, name: fn.name, input: args })
    else content.push(toolCall(id, fn.name, asText(args)))
  })

  const u = asRecord(root.usage) ?? {}
  const usage: Usage = { inputTokens: asNumber(u.prompt_tokens), outputTokens: asNumber(u.completion_tokens) }
  const details = asRecord(u.prompt_tokens_details)
  if (details && typeof details.cached_tokens === 'number') usage.cacheReadTokens = details.cached_tokens

  return {
    message: { role: 'assistant', content },
    stopReason: mapFinishReason(choice.finish_reason, callCount > 0),
    usage,
    model: asText(root.model) || config.model,
  }
}

function createOpenAiClient(config: ProviderConfig, deps: AdapterDeps): LlmClient {
  return {
    async generate(req: GenerateRequest): Promise<GenerateResult> {
      const { json } = await postJson({
        fetch: deps.fetch,
        url: openAiEndpoint(config.baseUrl),
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.apiKey}`,
          ...(config.extraHeaders ?? {}),
        },
        body: buildOpenAiBody(config, req),
        timeoutMs: requestTimeoutMs(config.timeoutMs, req.minTimeoutMs),
        signal: req.signal,
      })
      return parseOpenAiResponse(json, config)
    },
  }
}

/** GET {baseUrl}/models: the model list of OpenAI-compatible APIs, shaped {data:[{id}]}. */
async function listOpenAiModels(config: ProviderConfig, deps: AdapterDeps & { signal?: AbortSignal }): Promise<RemoteModel[]> {
  const base = config.baseUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/, '')
  const { json } = await getJson({
    fetch: deps.fetch,
    url: joinUrl(base, '/models'),
    headers: { authorization: `Bearer ${config.apiKey}`, ...(config.extraHeaders ?? {}) },
    timeoutMs: LIST_MODELS_TIMEOUT_MS,
    signal: deps.signal,
  })
  const root = asRecord(json) ?? {}
  // Some compatible services give an array directly
  const list = [json, root.data, root.models].find(Array.isArray)
  return remoteModels(list, (m, raw) => ({ id: [raw, m.id, m.name].find((v) => typeof v === 'string') }))
}

export const openaiChat: Adapter = {
  label: N_('OpenAI-compatible (Chat Completions)'),
  baseUrlExample: 'https://api.openai.com/v1',
  extraBodyPlaceholder: '{"reasoning_effort": "low"}',
  extraBodyHint: N_('OpenAI-compatible request fields, e.g. {"reasoning_effort": "high"} or {"service_tier": "flex"}.'),
  options: [
    choice('maxTokensField', N_('Which field name sets the output limit. Newer OpenAI models need max_completion_tokens'), ['max_tokens', 'max_completion_tokens']),
    choice('systemRole', N_('Which role sends the system prompt'), ['system', 'developer']),
    toggle('replayReasoning', N_('Send the reasoning_content from responses back in later requests (a few services require it)'), false),
  ],
  create: createOpenAiClient,
  listModels: listOpenAiModels,
}
