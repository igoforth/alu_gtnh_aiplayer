// i18n-domain: server (the adapter's label and option descriptions are shown in the panel's provider settings)
// Anthropic 兼容的 Messages 接口：POST {baseUrl}/v1/messages
//
// 开关（ProviderConfig.options）：
//   authStyle              'x-api-key'（默认）| 'bearer' —— 第三方网关常用 Authorization: Bearer
//   promptCaching          true（默认）| false —— 给 system 和最后一个工具定义加 cache_control
//   cacheConversation      false（默认）| true —— 额外给最后一条消息加 cache_control，
//                          一轮里多步工具调用时前面的对话走缓存价。需要 promptCaching 开着。
//   cacheTtl               '5m'（默认）| '1h' —— 缓存存活时间；'1h' 给 cache_control 加上 ttl: '1h'
//                          并带上 extended-cache-ttl-2025-04-11 beta 头（写价 2×，高于 5 分钟的 1.25×）。
//   thinking               'default'（默认）| 'adaptive' | 'disabled' —— 是否设置 thinking 字段。
//                          extraBody.thinking 可以覆盖它。
//   effort                 'default'（默认）| 'low' | 'medium' | 'high' | 'xhigh' | 'max' ——
//                          设置 output_config.effort（不覆盖 extraBody.output_config.effort）。
//   dropMismatchedThinking false（默认）| true —— 请求头带 thinking-binding-controls beta，
//                          并在 thinking（选项或 extraBody）已配置为对象时加上 prefix_mismatch_behavior: "drop_block"
//                          （前缀变化后由服务端丢弃失效的 thinking 块，而不是直接 400）。
//
// 图片：工具结果里的图直接放在 tool_result 的内容里（文字块后面跟图片块）；user 消息里的图是普通的图片块。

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
/** 接口要求必须给 max_tokens；配置和请求都没给时用这个。 */
export const ANTHROPIC_DEFAULT_MAX_TOKENS = 4096

const THINKING_MODES = ['default', 'adaptive', 'disabled'] as const
const EFFORT_LEVELS = ['default', 'low', 'medium', 'high', 'xhigh', 'max'] as const

interface AnthropicOptions {
  authStyle: 'x-api-key' | 'bearer'
  promptCaching: boolean
  cacheConversation: boolean
  cacheTtl: '5m' | '1h'
  thinking: (typeof THINKING_MODES)[number]
  effort: (typeof EFFORT_LEVELS)[number]
  dropMismatchedThinking: boolean
}

function readOptions(config: ProviderConfig): AnthropicOptions {
  const o = config.options ?? {}
  const promptCaching = o.promptCaching !== false
  const thinking = THINKING_MODES.find((v) => v === o.thinking) ?? 'default'
  const effort = EFFORT_LEVELS.find((v) => v === o.effort) ?? 'default'
  return {
    authStyle: o.authStyle === 'bearer' ? 'bearer' : 'x-api-key',
    promptCaching,
    cacheConversation: promptCaching && o.cacheConversation === true,
    cacheTtl: o.cacheTtl === '1h' ? '1h' : '5m',
    thinking,
    effort,
    dropMismatchedThinking: o.dropMismatchedThinking === true,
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

export function buildAnthropicBody(config: ProviderConfig, req: GenerateRequest): Record<string, unknown> {
  const options = readOptions(config)

  // 格式约束（角色交替、结果紧跟调用、结果排在文本前、无空块）由 normalizeMessages 保证。
  // thinking / redacted_thinking 等 OpaquePart 留在原位置，原样写回。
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
          const block: Block = {
            type: 'tool_result',
            tool_use_id: p.toolCallId,
            // 没有图时内容还是一个字符串（和以前一样）；有图时是文字块加图片块（文字块不能是空的）
            content: images.length === 0 ? p.content : [...(p.content.trim().length > 0 ? [{ type: 'text', text: p.content }] : []), ...images.map(imageBlock)],
          }
          if (p.isError) block.is_error = true
          content.push(block)
        }
      }
      wire.push({ role: 'user', content })
    }
  }
  // 接口要求第一条是 user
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
    if (options.promptCaching) tools[tools.length - 1]!.cache_control = cacheControl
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
      // thinking、redacted_thinking，以及以后新增的块类型：原样留着，回放时放回原位置。
      content.push({ type: 'opaque', provider: ANTHROPIC_KIND, data: block })
    }
  }

  const u = asRecord(root.usage) ?? {}
  const cacheRead = asNumber(u.cache_read_input_tokens)
  const cacheWrite = asNumber(u.cache_creation_input_tokens)
  // Anthropic 的 input_tokens 不含缓存读写，统一口径里要加回去。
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

function createAnthropicClient(config: ProviderConfig, deps: AdapterDeps): LlmClient {
  const options = readOptions(config)
  return {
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
      const send = (request: GenerateRequest) =>
        postJson({
          fetch: deps.fetch,
          url: anthropicEndpoint(config.baseUrl),
          headers,
          body: buildAnthropicBody(config, request),
          timeoutMs: requestTimeoutMs(config.timeoutMs, request.minTimeoutMs),
          signal: request.signal,
        })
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

/** GET {baseUrl}/v1/models：Anthropic 的模型列表，形状是 {data:[{id, display_name}]}。第三方网关不一定有这个接口。 */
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
      key: 'dropMismatchedThinking',
      description: N_('Send the thinking-binding-controls beta header and ask the server to drop thinking blocks whose prefix no longer matches when thinking is configured'),
      type: 'boolean',
      default: false,
    },
  ],
  create: createAnthropicClient,
  listModels: listAnthropicModels,
}
