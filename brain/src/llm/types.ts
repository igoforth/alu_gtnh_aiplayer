// The common types of the model call layer. This layer knows nothing of Minecraft or of the agent.

import type { SpawnFn } from './antigravity.ts'
import type { ChatGptAccount } from './chatgpt-account.ts'
import type { QueryFn } from './claude-code.ts'
import type { ProviderKind } from './registry.ts'

export interface TextPart {
  type: 'text'
  text: string
}

export interface ToolCallPart {
  type: 'tool_call'
  id: string
  name: string
  input: unknown
  /**
   * Filled in by the adapter when the arguments the model gave aren't valid JSON. The layer above should not run the
   * call, but answer with an isError tool result so that the model tries again.
   */
  invalid?: { reason: string; raw: string }
}

/** An image for the model to look at. */
export interface ImageAttachment {
  /**
   * What the image is (one sentence, for the model). Used in the placeholder text left in place once the image is no
   * longer attached.
   */
  label: string
  mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
  /** The file's contents, base64. */
  data: string
}

/** An image placed directly in a user message. */
export interface ImagePart {
  type: 'image'
  image: ImageAttachment
}

export interface ToolResultPart {
  type: 'tool_result'
  toolCallId: string
  content: string
  isError?: boolean
  /**
   * Images that come with a tool result (rough maps, images the owner uploaded, screenshots, …). The layer above only
   * adds them when the model can see images.
   * Images are expensive: they are attached only in the turn that produced them and replaced by a placeholder
   * sentence afterwards (see withoutImages / keepLatestImages in messages.ts).
   */
  images?: ImageAttachment[]
  /**
   * A tool search's result: the tools it found, by name; `content` holds them as text, each with its description and
   * input schema. An adapter that defers tool definitions on the model API (GenerateRequest.deferredTools) sends the
   * names as references, which the API expands into the definitions; every other adapter sends the text.
   */
  toolReferences?: string[]
}

/**
 * Content specific to one provider that must be sent back unchanged (for example Anthropic's thinking blocks).
 * Replayed only to the kind of adapter that produced it (provider equals the adapter's kind); other adapters drop it.
 */
export interface OpaquePart {
  type: 'opaque'
  provider: string
  data: unknown
}

export type UserPart = TextPart | ToolResultPart | ImagePart
export type AssistantPart = TextPart | ToolCallPart | OpaquePart

export type UserMessage = { role: 'user'; content: UserPart[] }
export type AssistantMessage = { role: 'assistant'; content: AssistantPart[] }
export type Message = UserMessage | AssistantMessage

export interface ToolSpec {
  name: string
  description: string
  /** JSON Schema */
  inputSchema: object
}

export interface GenerateRequest {
  system: string
  messages: Message[]
  tools: ToolSpec[]
  /**
   * Tools the model is not shown until it finds them through a tool search (one of `tools`): their definitions, for
   * an adapter whose model API holds such definitions back and loads them on demand (LlmClient.loadsFoundTools).
   * Other adapters ignore them: there a found tool is described in the search's result and run through a tool of
   * `tools`.
   */
  deferredTools?: ToolSpec[]
  maxOutputTokens?: number
  /**
   * The output of this call must be allowed at least this many tokens: used when the model's configured limit is
   * smaller (or absent); a larger configured limit is kept.
   */
  minOutputTokens?: number
  /**
   * This call must wait at least this long (ms): used when the model's configured timeout is shorter (or absent); a
   * longer configured timeout is kept. For calls that write something very long.
   */
  minTimeoutMs?: number
  /**
   * Don't retry this call when it times out: with the same input and the same timeout the outcome would be the same.
   * Other retryable errors are retried as usual.
   */
  noRetryOnTimeout?: boolean
  temperature?: number
  /**
   * The conversation goes on after this call's reply ends the turn: later requests will be these messages, the
   * reply, and what comes next. An adapter that holds a session for the conversation may keep it for them.
   */
  lasting?: boolean
  signal?: AbortSignal
}

export interface Usage {
  /**
   * Total input tokens, including cache reads and writes (the adapters convert each provider's figure to this
   * meaning).
   */
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  /**
   * Input tokens of this single model request alone when `inputTokens` includes catch-up tokens from earlier steps in
   * the same session (0 when none of `inputTokens` came from a single measured step).
   */
  contextInputTokens?: number
}

export type StopReason = 'end' | 'tool_use' | 'max_tokens' | 'other'

export interface InputTransformation {
  type: string
  path?: string
  reason?: string
}

export interface GenerateResult {
  message: AssistantMessage
  stopReason: StopReason
  usage: Usage
  model: string
  /** Server-side input adjustments reported by the endpoint (e.g. Anthropic dropped thinking blocks). */
  inputTransformations?: InputTransformation[]
  /**
   * True when this tool-call reply is another call from the same model response as the preceding step rather than a
   * fresh model call (Antigravity delivers parallel tool calls one by one as each MCP request arrives).
   */
  sameStep?: boolean
}

export interface LlmClient {
  generate(req: GenerateRequest): Promise<GenerateResult>
  /**
   * This client's model API loads deferred tool definitions when a tool result refers to them (ToolResultPart.
   * toolReferences), so the model calls a tool it found by the tool's own name.
   */
  loadsFoundTools?: boolean
  /**
   * Parallel tool calls from a single model response arrive across consecutive generate() calls (`sameStep: true`)
   * rather than all at once.
   */
  mayContinueStep?: boolean
}

export interface ProviderConfig {
  id: string
  label: string
  kind: ProviderKind
  /** openai-chat example: https://api.openai.com/v1   anthropic-messages example: https://api.anthropic.com */
  baseUrl: string
  apiKey: string
  model: string
  maxOutputTokens?: number
  temperature?: number
  timeoutMs?: number
  extraHeaders?: Record<string, string>
  /** Shallow-merged into the request body, for provider-specific parameters */
  extraBody?: Record<string, unknown>
  /** The adapter's own options, see each adapter's file */
  options?: Record<string, unknown>
  /**
   * This model can see images. Not the adapter's concern (an adapter sends any image it gets); the layer above
   * decides by it whether to put images into messages.
   */
  vision?: boolean
}

/** The record handed to the layer above for accounting after every successful call. */
export interface UsageRecord {
  providerId: string
  kind: string
  model: string
  usage: Usage
  durationMs: number
}

/** Description from which the panel renders "adapter options". */
export interface AdapterOptionInfo {
  key: string
  description: string
  type: 'boolean' | 'enum'
  values?: string[]
  default: string | boolean
  /**
   * What this option belongs to: provider is a matter of the API (for example which header the key goes in) and the
   * same for all models under it; model is a matter of the model (for example which field name the output limit
   * uses). model when absent.
   */
  scope?: 'provider' | 'model'
}

/** An available model fetched from the API. */
export interface RemoteModel {
  /** The model's name: exactly what goes into requests. */
  id: string
  /** The display name given by the API; may be absent. */
  label?: string
}

export interface AdapterDeps {
  /** A replaceable fetch; the built-in one by default. */
  fetch?: typeof fetch
  /** Replaces the Agent SDK's query() for the claude-code adapter (tests). */
  claudeQuery?: QueryFn
  /** Starts the Antigravity CLI for the antigravity adapter in place of a real process (tests). */
  antigravitySpawn?: SpawnFn
  /** The ChatGPT sign-in the chatgpt adapter uses in place of the process's own (tests). */
  chatgptAccount?: ChatGptAccount
}

/** The adapter for one API. Adding one = writing an object like this and registering it in registry.ts. */
export interface Adapter {
  label: string
  baseUrlExample: string
  /** Has a sign-in of its own (a subscription): the provider has no base URL and no API key. */
  local?: {
    /** What it is called; a provider without a label is named after it. */
    name: string
    /** Whose login it uses, for the panel's provider card (translatable via N_). */
    signIn: string
    /** What to do before using it, shown in the panel's provider form in place of the address and key (translatable via N_). */
    hint: string
    /** The sign-in is made on the panel itself: which account box the provider's card shows. */
    account?: string
  }
  /** Example JSON placeholder shown in the panel's "Extra request parameters" box. */
  extraBodyPlaceholder?: string
  /** Short hint shown under the panel's "Extra request parameters" box (translatable via N_). */
  extraBodyHint?: string
  /** True when this adapter ignores extraBody (e.g. Claude Code makes the request itself). */
  ignoresExtraBody?: boolean
  options: AdapterOptionInfo[]
  create(config: ProviderConfig, deps: AdapterDeps): LlmClient
  /**
   * Asks this API which models it has. Not every provider has such an endpoint; those without leave this out. Throws
   * an LlmError when the list can't be fetched. config.model isn't used.
   */
  listModels?(config: ProviderConfig, deps: AdapterDeps & { signal?: AbortSignal }): Promise<RemoteModel[]>
}
