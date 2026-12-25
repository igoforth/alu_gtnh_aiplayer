// i18n-domain: server (the adapter's label and option descriptions are shown in the panel's provider settings)
// Anthropic-compatible Messages API: POST {baseUrl}/v1/messages
//
// Options (ProviderConfig.options):
//   authStyle              'x-api-key' (default) | 'bearer': third-party gateways often use Authorization: Bearer
//   promptCaching          true (default) | false: adds cache_control to system and to the last tool definition
//   cacheConversation      false (default) | true: also adds cache_control to the last message, so that during a turn
//                          with many tool steps the conversation so far is billed at the cache price. Needs
//                          promptCaching to be on.
//   cacheTtl               '5m' (default) | '1h': how long the cache lives; '1h' adds ttl: '1h' to cache_control and
//                          sends the extended-cache-ttl-2025-04-11 beta header (writes cost 2×, against 1.25× for 5
//                          minutes).
//   thinking               'default' (default) | 'adaptive' | 'disabled': whether to set the thinking field.
//                          extraBody.thinking can override it.
//   effort                 'default' (default) | 'low' | 'medium' | 'high' | 'xhigh' | 'max': sets
//                          output_config.effort (doesn't override extraBody.output_config.effort).
//   dropMismatchedThinking false (default) | true: sends the thinking-binding-controls beta header, and when thinking
//                          (from the option or extraBody) is configured as an object, adds
//                          prefix_mismatch_behavior: "drop_block" (after the prefix changes, the server drops
//                          thinking
//                          blocks that became invalid instead of answering 400).
//   toolSearch             'auto' (default) | 'native' | 'call': how tools the model finds through the brain's tool
//                          search reach it. native sends the deferred tools' definitions with defer_loading: true
//                          and gives a search's result as tool_reference blocks, which the API expands, so a found
//                          tool is called by its own name and the cached prefix (the loaded tools) never changes
//                          (platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool, Claude 4.5 and
//                          later). call sends neither: the search's result is text and a found tool is run through
//                          use_tool. auto is native when the base URL is Anthropic's own and call for any other
//                          address, since a compatible gateway cannot be assumed to take these fields. When the API
//                          refuses them (an older model), the client goes on as call for the rest of the process.
//
// Images: those in tool results go directly into the content of tool_result (a text block followed by image blocks);
// those in user messages are ordinary image blocks.

import { LlmError } from './errors.ts'
import { LIST_MODELS_TIMEOUT_MS, asNumber, asRecord, getJson, joinUrl, parseInputTransformations, postJson, requestTimeoutMs } from './http.ts'
import { normalizeMessages, stripAnthropicThinking } from './messages.ts'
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
} from './types.ts'
import { N_ } from '../i18n/index.ts'

export const ANTHROPIC_KIND = 'anthropic-messages'
export const ANTHROPIC_VERSION = '2023-06-01'
export const EXTENDED_CACHE_TTL_BETA = 'extended-cache-ttl-2025-04-11'
export const THINKING_BINDING_BETA = 'thinking-binding-controls-2026-08-01'
/** Anthropic rejects replayed thinking blocks whose signature no longer matches the preceding prefix. */
export const THINKING_SIGNATURE_ERROR_RE = /invalid `signature` in `thinking` block|bound to a different conversation|prefix_mismatch_behavior/i
/** The API requires max_tokens; this is used when neither the config nor the request gives it. */
export const ANTHROPIC_DEFAULT_MAX_TOKENS = 4096

const THINKING_MODES = ['default', 'adaptive', 'disabled'] as const
const EFFORT_LEVELS = ['default', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const TOOL_SEARCH_MODES = ['auto', 'native', 'call'] as const
/** The API's words for refusing deferred definitions or references to them. */
export const TOOL_SEARCH_REFUSED_RE = /defer_loading|tool_reference|tool reference/i

interface AnthropicOptions {
  authStyle: 'x-api-key' | 'bearer'
  promptCaching: boolean
  cacheConversation: boolean
  cacheTtl: '5m' | '1h'
  thinking: (typeof THINKING_MODES)[number]
  effort: (typeof EFFORT_LEVELS)[number]
  dropMismatchedThinking: boolean
  /** Deferred tool definitions and references to them are sent to this API. */
  nativeToolSearch: boolean
}

function isAnthropicHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === 'api.anthropic.com'
  } catch {
    return false
  }
}

function readOptions(config: ProviderConfig): AnthropicOptions {
  const o = config.options ?? {}
  const promptCaching = o.promptCaching !== false
  const thinking = THINKING_MODES.find((v) => v === o.thinking) ?? 'default'
  const effort = EFFORT_LEVELS.find((v) => v === o.effort) ?? 'default'
  const toolSearch = TOOL_SEARCH_MODES.find((v) => v === o.toolSearch) ?? 'auto'
  return {
    authStyle: o.authStyle === 'bearer' ? 'bearer' : 'x-api-key',
    promptCaching,
    cacheConversation: promptCaching && o.cacheConversation === true,
    cacheTtl: o.cacheTtl === '1h' ? '1h' : '5m',
    thinking,
    effort,
    dropMismatchedThinking: o.dropMismatchedThinking === true,
    nativeToolSearch: toolSearch === 'native' || (toolSearch === 'auto' && isAnthropicHost(config.baseUrl)),
  }
}

function mergeBetaHeader(headers: Record<string, string>, value: string): Record<string, string> {
  const existingKey = Object.keys(headers).find((k) => k.toLowerCase() === 'anthropic-beta')
  if (!existingKey) return { ...headers, 'anthropic-beta': value }
  const parts = headers[existingKey]!.split(',').map((s) => s.trim()).filter(Boolean)
  if (parts.includes(value)) return headers
  return { ...headers, [existingKey]: [...parts, value].join(',') }
}

function isThinkingSignatureError(e: unknown): e is LlmError {
  return e instanceof LlmError && e.kind === 'bad_request' && e.status === 400 && THINKING_SIGNATURE_ERROR_RE.test(e.message)
}

export function anthropicEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '')
  if (trimmed.endsWith('/v1/messages')) return trimmed
  if (trimmed.endsWith('/v1')) return joinUrl(trimmed, '/messages')
  return joinUrl(trimmed, '/v1/messages')
}

const CACHE_CONTROL_5M = { type: 'ephemeral' } as const
const CACHE_CONTROL_1H = { type: 'ephemeral', ttl: '1h' } as const
type Block = Record<string, unknown>

function cacheControlFor(options: AnthropicOptions): Block {
  return options.cacheTtl === '1h' ? CACHE_CONTROL_1H : CACHE_CONTROL_5M
}

function imageBlock(image: ImageAttachment): Block {
  return { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } }
}

export function buildAnthropicBody(config: ProviderConfig, req: GenerateRequest, opts: { nativeToolSearch?: boolean } = {}): Record<string, unknown> {
  const options = readOptions(config)
  // Deferred definitions go out only with tools to find them by, and never once the API has refused them
  const deferred = (opts.nativeToolSearch ?? options.nativeToolSearch) && req.tools.length > 0 ? (req.deferredTools ?? []) : []
  /** The names a tool_reference may point at: the API answers 400 to one that is not defined in this request. */
  const referable = new Set(deferred.map((t) => t.name))

  // normalizeMessages guarantees the format constraints (alternating roles, results right after their calls, results
  // before text, no empty blocks).
  // OpaqueParts such as thinking / redacted_thinking stay in place and are written back unchanged.
  const messages = normalizeMessages(req.messages, { keepOpaque: (p) => p.provider === ANTHROPIC_KIND })
  const wire: { role: 'user' | 'assistant'; content: Block[] }[] = []
  for (const m of messages) {
    if (m.role === 'assistant') {
      const content: Block[] = []
      for (const p of m.content) {
        if (p.type === 'text') content.push({ type: 'text', text: p.text })
        else if (p.type === 'tool_call') {
          const input = p.invalid ? {} : (asRecord(p.input) ?? {})
          content.push({ type: 'tool_use', id: p.id, name: p.name, input })
        } else {
          const block = asRecord(p.data)
          if (block) content.push(block)
        }
      }
      if (content.length > 0) wire.push({ role: 'assistant', content })
    } else {
      const content: Block[] = []
      for (const p of m.content) {
        if (p.type === 'text') content.push({ type: 'text', text: p.text })
        else if (p.type === 'image') content.push(imageBlock(p.image))
        else {
          const images = p.images ?? []
          const references = (p.toolReferences ?? []).filter((name) => referable.has(name))
          if (references.length > 0 && !p.isError) {
            // A tool search's result: the API puts each referenced tool's definition here, in place of our text
            content.push({ type: 'tool_result', tool_use_id: p.toolCallId, content: references.map((name) => ({ type: 'tool_reference', tool_name: name })) })
            continue
          }
          const block: Block = {
            type: 'tool_result',
            tool_use_id: p.toolCallId,
            // Without images the content stays a single string; with images it is a text block plus image blocks (a
            // text block can't be empty)
            content: images.length === 0 ? p.content : [...(p.content.trim().length > 0 ? [{ type: 'text', text: p.content }] : []), ...images.map(imageBlock)],
          }
          if (p.isError) block.is_error = true
          content.push(block)
        }
      }
      wire.push({ role: 'user', content })
    }
  }
  // The API requires the first message to be user
  if (wire.length === 0 || wire[0]!.role !== 'user') {
    wire.unshift({ role: 'user', content: [{ type: 'text', text: '(continue)' }] })
  }
  const cacheControl = cacheControlFor(options)
  if (options.cacheConversation) {
    const last = wire[wire.length - 1]!
    const block = last.content[last.content.length - 1]
    if (last.role === 'user' && block) last.content[last.content.length - 1] = { ...block, cache_control: cacheControl }
  }

  const body: Record<string, unknown> = {
    model: config.model,
    max_tokens: Math.max(req.minOutputTokens ?? 0, req.maxOutputTokens ?? config.maxOutputTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS),
    messages: wire,
  }
  if (req.system.trim().length > 0) {
    body.system = options.promptCaching
      ? [{ type: 'text', text: req.system, cache_control: cacheControl }]
      : req.system
  }
  if (req.tools.length > 0) {
    const tools: Block[] = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    }))
    // The mark goes on the last loaded tool: a deferred one cannot carry it, and is no part of the cached prefix
    if (options.promptCaching) tools[tools.length - 1]!.cache_control = cacheControl
    for (const t of deferred) tools.push({ name: t.name, description: t.description, input_schema: t.inputSchema, defer_loading: true })
    body.tools = tools
  }
  const temperature = req.temperature ?? config.temperature
  if (temperature !== undefined) body.temperature = temperature
  if (options.thinking !== 'default') body.thinking = { type: options.thinking }
  const extra = config.extraBody ?? {}
  const merged: Record<string, unknown> = { ...body, ...extra }
  if (options.effort !== 'default') {
    const outputConfig = asRecord(merged.output_config) ?? {}
    if (outputConfig.effort === undefined) {
      merged.output_config = { ...outputConfig, effort: options.effort }
    }
  }
  if (options.dropMismatchedThinking) {
    const thinking = asRecord(merged.thinking)
    if (thinking) {
      const binding = asRecord(thinking.block_binding) ?? {}
      merged.thinking = {
        ...thinking,
        block_binding: { ...binding, prefix_mismatch_behavior: 'drop_block' },
      }
    }
  }
  return merged
}

function mapStopReason(reason: unknown): StopReason {
  if (reason === 'end_turn' || reason === 'stop_sequence') return 'end'
  if (reason === 'tool_use') return 'tool_use'
  if (reason === 'max_tokens') return 'max_tokens'
  return 'other'
}

export function parseAnthropicResponse(json: unknown, config: ProviderConfig): GenerateResult {
  const root = asRecord(json) ?? {}
  if (!Array.isArray(root.content)) {
    const err = asRecord(root.error)
    const detail = err && typeof err.message === 'string' ? err.message : JSON.stringify(json).slice(0, 300)
    throw new LlmError('server', `response has no content: ${detail}`)
  }
  const content: AssistantPart[] = []
  for (const raw of root.content) {
    const block = asRecord(raw)
    if (!block) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      if (block.text.length > 0) content.push({ type: 'text', text: block.text })
    } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
      content.push({ type: 'tool_call', id: block.id, name: block.name, input: block.input ?? {} })
    } else {
      // thinking, redacted_thinking and any block types added in the future: keep them as they are and put them back
      // in place on replay.
      content.push({ type: 'opaque', provider: ANTHROPIC_KIND, data: block })
    }
  }

  const u = asRecord(root.usage) ?? {}
  const cacheRead = asNumber(u.cache_read_input_tokens)
  const cacheWrite = asNumber(u.cache_creation_input_tokens)
  // Anthropic's input_tokens excludes cache reads and writes; the unified meaning adds them back.
  const usage: Usage = {
    inputTokens: asNumber(u.input_tokens) + cacheRead + cacheWrite,
    outputTokens: asNumber(u.output_tokens),
  }
  if (typeof u.cache_read_input_tokens === 'number') usage.cacheReadTokens = cacheRead
  if (typeof u.cache_creation_input_tokens === 'number') usage.cacheWriteTokens = cacheWrite

  const inputTransformations = parseInputTransformations(root.input_transformations)

  return {
    message: { role: 'assistant', content },
    stopReason: mapStopReason(root.stop_reason),
    usage,
    model: typeof root.model === 'string' && root.model.length > 0 ? root.model : config.model,
    ...(inputTransformations.length > 0 ? { inputTransformations } : {}),
  }
}

function isToolSearchRefusal(e: unknown): e is LlmError {
  return e instanceof LlmError && e.kind === 'bad_request' && e.status === 400 && TOOL_SEARCH_REFUSED_RE.test(e.message)
}

function createAnthropicClient(config: ProviderConfig, deps: AdapterDeps): LlmClient {
  const options = readOptions(config)
  /** The API refused deferred definitions: from then on a search's result goes as text. */
  let refused = false
  return {
    get loadsFoundTools() {
      return options.nativeToolSearch && !refused
    },
    async generate(req: GenerateRequest): Promise<GenerateResult> {
      const auth: Record<string, string> =
        options.authStyle === 'bearer' ? { authorization: `Bearer ${config.apiKey}` } : { 'x-api-key': config.apiKey }
      const baseHeaders: Record<string, string> = {
        'content-type': 'application/json',
        'anthropic-version': ANTHROPIC_VERSION,
        ...auth,
        ...(config.extraHeaders ?? {}),
      }
      let headers = baseHeaders
      if (options.cacheTtl === '1h') headers = mergeBetaHeader(headers, EXTENDED_CACHE_TTL_BETA)
      if (options.dropMismatchedThinking) headers = mergeBetaHeader(headers, THINKING_BINDING_BETA)
      const post = (request: GenerateRequest) =>
        postJson({
          fetch: deps.fetch,
          url: anthropicEndpoint(config.baseUrl),
          headers,
          body: buildAnthropicBody(config, request, { nativeToolSearch: options.nativeToolSearch && !refused }),
          timeoutMs: requestTimeoutMs(config.timeoutMs, request.minTimeoutMs),
          signal: request.signal,
        })
      const send = async (request: GenerateRequest) => {
        try {
          return await post(request)
        } catch (e) {
          if (refused || !options.nativeToolSearch || (request.deferredTools ?? []).length === 0 || !isToolSearchRefusal(e)) throw e
          // The model or the gateway does not take deferred definitions. The same request without them is whole:
          // the search's result carries each found tool as text, and use_tool runs it.
          refused = true
          console.error(`[anthropic] ${config.model} refused deferred tool definitions (${e.message.slice(0, 200)}); tools found by search are run through use_tool from here on`)
          return post(request)
        }
      }
      try {
        const { json } = await send(req)
        return parseAnthropicResponse(json, config)
      } catch (e) {
        if (!isThinkingSignatureError(e)) throw e
        const cleaned = stripAnthropicThinking(req.messages, 0)
        if (cleaned.stripped === 0) throw e
        const { json } = await send({ ...req, messages: cleaned.messages })
        return parseAnthropicResponse(json, config)
      }
    },
  }
}

/**
 * GET {baseUrl}/v1/models: Anthropic's model list, shaped {data:[{id, display_name}]}. Third-party gateways don't
 * necessarily have this endpoint.
 */
async function listAnthropicModels(config: ProviderConfig, deps: AdapterDeps & { signal?: AbortSignal }): Promise<RemoteModel[]> {
  const options = readOptions(config)
  const auth: Record<string, string> = options.authStyle === 'bearer' ? { authorization: `Bearer ${config.apiKey}` } : { 'x-api-key': config.apiKey }
  const { json } = await getJson({
    fetch: deps.fetch,
    url: `${anthropicEndpoint(config.baseUrl).replace(/\/messages$/, '/models')}?limit=1000`,
    headers: { 'anthropic-version': ANTHROPIC_VERSION, ...auth, ...(config.extraHeaders ?? {}) },
    timeoutMs: LIST_MODELS_TIMEOUT_MS,
    signal: deps.signal,
  })
  const data = asRecord(json)?.data
  if (!Array.isArray(data)) throw new LlmError('server', 'the response has no list of models')
  const models: RemoteModel[] = []
  for (const item of data) {
    const m = asRecord(item)
    if (typeof m?.id !== 'string' || m.id.length === 0) continue
    models.push(typeof m.display_name === 'string' && m.display_name.length > 0 && m.display_name !== m.id ? { id: m.id, label: m.display_name } : { id: m.id })
  }
  return models
}

export const anthropicMessages: Adapter = {
  label: N_('Anthropic-compatible (Messages)'),
  baseUrlExample: 'https://api.anthropic.com',
  extraBodyPlaceholder: '{"thinking": {"type": "enabled", "budget_tokens": 4096}}',
  extraBodyHint: N_(
    'Anthropic Messages fields, e.g. {"thinking": {"type": "enabled", "budget_tokens": 4096}} or {"cache_control": {"type": "ephemeral", "ttl": "1h"}}. Do not use reasoning_effort here.',
  ),
  options: [
    {
      key: 'authStyle',
      description: N_('Which request header carries the API key. Third-party gateways often use bearer'),
      type: 'enum',
      values: ['x-api-key', 'bearer'],
      default: 'x-api-key',
      scope: 'provider',
    },
    {
      key: 'promptCaching',
      description: N_('Mark the system prompt and tool definitions for caching (saves money)'),
      type: 'boolean',
      default: true,
    },
    {
      key: 'cacheConversation',
      description: N_('Cache the conversation history too: saves more when a turn makes several tool calls. Needs the option above turned on'),
      type: 'boolean',
      default: false,
    },
    {
      key: 'cacheTtl',
      description: N_('Prompt cache lifetime. 1h avoids cold rewrites after pauses longer than 5 minutes (2x write cost vs 1.25x for 5m) and sends the extended-cache-ttl beta header'),
      type: 'enum',
      values: ['5m', '1h'],
      default: '5m',
    },
    {
      key: 'thinking',
      description: N_('Thinking mode. default leaves it unset (or uses extraBody.thinking); adaptive lets supported models decide when to think; disabled turns thinking off'),
      type: 'enum',
      values: [...THINKING_MODES],
      default: 'default',
    },
    {
      key: 'effort',
      description: N_('Sets output_config.effort for adaptive thinking models. default leaves it unset'),
      type: 'enum',
      values: [...EFFORT_LEVELS],
      default: 'default',
    },
    {
      key: 'toolSearch',
      description: N_('How tools found by search are loaded. native uses the API\'s deferred tool definitions (Claude 4.5 and later); call runs them through use_tool; auto is native on api.anthropic.com and call elsewhere'),
      type: 'enum',
      values: [...TOOL_SEARCH_MODES],
      default: 'auto',
    },
    {
      key: 'dropMismatchedThinking',
      description: N_('Send the thinking-binding-controls beta header and ask the server to drop thinking blocks whose prefix no longer matches when thinking is configured'),
      type: 'boolean',
      default: false,
    },
  ],
  create: createAnthropicClient,
  listModels: listAnthropicModels,
}
