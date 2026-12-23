// Adapter registry. To add an API: add a file under llm/ that exports an Adapter, then a line in ADAPTERS.
// The ProviderKind type and the panel's "API type" dropdown both come from this table; nothing else needs changing.

import { anthropicMessages } from './anthropic-messages.ts'
import { chatgpt } from './chatgpt.ts'
import type { ChatGptAccount } from './chatgpt-account.ts'
import { claudeCode } from './claude-code.ts'
import { LlmError } from './errors.ts'
import { openaiChat } from './openai-chat.ts'
import { withRetry } from './retry.ts'
import type { RetryOptions } from './retry.ts'
import type { LlmErrorKind } from './errors.ts'
import type { QueryFn } from './claude-code.ts'
import type { Adapter, AdapterOptionInfo, GenerateRequest, LlmClient, ProviderConfig, RemoteModel, UsageRecord } from './types.ts'
import { errorText } from '../util.ts'

export const ADAPTERS = {
  'openai-chat': openaiChat,
  'anthropic-messages': anthropicMessages,
  'claude-code': claudeCode,
  chatgpt,
} satisfies Record<string, Adapter>

export type ProviderKind = keyof typeof ADAPTERS

export function isProviderKind(kind: unknown): kind is ProviderKind {
  return typeof kind === 'string' && Object.hasOwn(ADAPTERS, kind)
}

export interface AdapterInfo {
  kind: ProviderKind
  label: string
  baseUrlExample: string
  local: boolean
  /** Of a local adapter: whose login it uses, and what to do before using it. */
  signIn?: string
  localHint?: string
  /** Of an adapter whose sign-in is made on the panel: which account box its providers show. */
  account?: string
  extraBodyPlaceholder?: string
  extraBodyHint?: string
  ignoresExtraBody?: boolean
  options: AdapterOptionInfo[]
}

export function listAdapters(): AdapterInfo[] {
  return (Object.keys(ADAPTERS) as ProviderKind[]).map((kind) => {
    const a: Adapter = ADAPTERS[kind]
    return {
      kind,
      label: a.label,
      baseUrlExample: a.baseUrlExample,
      local: a.local !== undefined,
      ...(a.local ? { signIn: a.local.signIn, localHint: a.local.hint, ...(a.local.account ? { account: a.local.account } : {}) } : {}),
      ...(a.extraBodyPlaceholder ? { extraBodyPlaceholder: a.extraBodyPlaceholder } : {}),
      ...(a.extraBodyHint ? { extraBodyHint: a.extraBodyHint } : {}),
      ...(a.ignoresExtraBody ? { ignoresExtraBody: true } : {}),
      options: a.options,
    }
  })
}

export interface RemoteModelsResult {
  ok: boolean
  /** On success: the models the API says it has, sorted by name. */
  models?: RemoteModel[]
  /** On failure: why. unsupported means this API type has no such thing as listing models. */
  error?: { kind: LlmErrorKind | 'unsupported' | 'unknown'; status?: number; message: string }
}

/**
 * Asks an API which models it has, to choose from when filling in the model name on the panel. No retries; failing to
 * get the list isn't a fault, since the name can still be typed by hand.
 * config.model isn't used and may be empty.
 */
export async function listRemoteModels(config: ProviderConfig, opts: { fetch?: typeof fetch; signal?: AbortSignal; chatgptAccount?: ChatGptAccount } = {}): Promise<RemoteModelsResult> {
  if (!isProviderKind(config.kind)) return { ok: false, error: { kind: 'bad_request', message: `unknown provider kind: ${String(config.kind)}` } }
  const adapter: Adapter = ADAPTERS[config.kind]
  if (!adapter.listModels) return { ok: false, error: { kind: 'unsupported', message: 'this kind of interface has no way to list its models' } }
  try {
    const models = await adapter.listModels(config, { ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.signal ? { signal: opts.signal } : {}), ...(opts.chatgptAccount ? { chatgptAccount: opts.chatgptAccount } : {}) })
    const unique = [...new Map(models.map((m) => [m.id, m])).values()].sort((a, b) => a.id.localeCompare(b.id))
    return { ok: true, models: unique }
  } catch (e) {
    if (e instanceof LlmError) {
      const error: NonNullable<RemoteModelsResult['error']> = { kind: e.kind, message: e.message }
      if (e.status !== undefined) error.status = e.status
      return { ok: false, error }
    }
    return { ok: false, error: { kind: 'unknown', message: errorText(e) } }
  }
}

export interface CreateClientOptions {
  /** Receives the usage after every successful call; the layer above does the accounting. */
  onUsage?: (record: UsageRecord) => void
  /** Retry options; false turns retries off (used when testing the connection). */
  retry?: RetryOptions | false
  fetch?: typeof fetch
  claudeQuery?: QueryFn
  chatgptAccount?: ChatGptAccount
}

/** Builds a ready client from the config: adapter → usage callback → retries. */
export function createClient(config: ProviderConfig, opts: CreateClientOptions = {}): LlmClient {
  if (!isProviderKind(config.kind)) {
    throw new LlmError('bad_request', `unknown provider kind: ${String(config.kind)}`)
  }
  const adapter: Adapter = ADAPTERS[config.kind]
  const raw = adapter.create(config, { ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.claudeQuery ? { claudeQuery: opts.claudeQuery } : {}), ...(opts.chatgptAccount ? { chatgptAccount: opts.chatgptAccount } : {}) })
  const metered: LlmClient = {
    get loadsFoundTools() {
      return raw.loadsFoundTools === true
    },
    async generate(req: GenerateRequest) {
      const started = performance.now()
      const result = await raw.generate(req)
      opts.onUsage?.({
        providerId: config.id,
        kind: config.kind,
        model: result.model,
        usage: result.usage,
        durationMs: Math.round(performance.now() - started),
      })
      return result
    },
  }
  return opts.retry === false ? metered : withRetry(metered, opts.retry ?? {})
}
