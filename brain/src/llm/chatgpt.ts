// i18n-domain: server (the adapter's label and option descriptions are shown in the panel's provider settings)
// The owner's ChatGPT plan through OpenAI's "Sign in with ChatGPT" (developers.openai.com/siwc, read 2026-12-23).
//
// No base URL and no API key: the owner signs in on the panel (chatgpt-account.ts), and requests go to the public
// Responses API, POST https://api.openai.com/v1/responses, with the sign-in's access token as the bearer. That
// endpoint is the only one OpenAI permits for plan use, so it is not configurable. For an API key use the
// OpenAI-compatible adapter.
//
// What the plan route asks, and this adapter does:
//   - `store: false` and `stream: true` on every request; the whole conversation is sent each time (no
//     previous_response_id), the system prompt as `instructions`;
//   - temperature, max_output_tokens, truncation, metadata, user and the other fields the route lists as unsupported
//     are never sent: a model's output limit and temperature have no effect here;
//   - success is `response.completed` only; the reply is collected from the stream (responses.ts);
//   - a 401 is answered by one token refresh and one more try.
// What it learns from a refusal, for the rest of the process:
//   - top-level function tools refused (`subscription_sharing_unsupported_capability` naming `tools`): the tools go in
//     one namespace, which OpenAI's page names as the supported form;
//   - `prompt_cache_key` refused: requests go without one;
//   - reasoning items refused in one request (another account or model made them): that request goes without them.
//
// Options (ProviderConfig.options):
//   effort           'default' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max': reasoning.effort;
//                    which values a model takes is the model's matter, and a refused one fails with OpenAI's words
//   replayReasoning  true (default) | false: gives the model's reasoning items back in later requests, as the API
//                    asks for tool calling with reasoning models
// extraBody is merged into the request (for example {"text": {"verbosity": "low"}}); extraHeaders are not sent.

import crypto from 'node:crypto'
import { chatGptAccount } from './chatgpt-account.ts'
import type { ChatGptAccount } from './chatgpt-account.ts'
import { ChatGptAuthError } from './chatgpt-auth.ts'
import { CONTEXT_LENGTH_RE, LlmError, classifyHttpError, parseRetryAfter } from './errors.ts'
import { LIST_MODELS_TIMEOUT_MS, asRecord, getJson, postEvents, requestTimeoutMs } from './http.ts'
import type { HttpRefusal } from './http.ts'
import { ResponsesStream, buildResponsesBody, hasReasoningItems, parseResponsesOutput, responsesUsage, withoutReasoningItems } from './responses.ts'
import type { Adapter, AdapterDeps, GenerateRequest, GenerateResult, LlmClient, ProviderConfig, RemoteModel } from './types.ts'
import { N_ } from '../i18n/index.ts'

export const CHATGPT_KIND = 'chatgpt'
export const CHATGPT_API = 'https://api.openai.com/v1'
export const USAGE_URL = 'https://chatgpt.com/settings/usage'
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
/** The one namespace the brain's tools go in when the route takes no top-level function tools. */
const TOOL_NAMESPACE = { name: 'player', description: "Everything the player can do and look up in the game: the brain's own tools." }

// The codes of developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery
export const USAGE_LIMIT_CODE = 'subscription_sharing_usage_limit_exceeded'
export const UNSUPPORTED_CAPABILITY_CODE = 'subscription_sharing_unsupported_capability'
const UNAVAILABLE_CODES = new Set(['subscription_sharing_usage_unavailable', 'subscription_sharing_user_unavailable'])
const NOT_ALLOWED_CODES = new Set(['subscription_sharing_user_not_eligible', 'subscription_sharing_invalid_user', 'chatpass_v2_scope_not_authorized', 'chatpass_v2_invalid_authorization_context'])
const REASONING_REFUSED_RE = /encrypted[_ ]content|reasoning item|could not be (?:verified|decrypted)|item with id 'rs_/i

/** An LlmError that keeps OpenAI's own code and the parameter it names. */
export class ChatGptPlanError extends LlmError {
  code: string
  param: string

  constructor(error: LlmError, code: string, param: string) {
    super(error.kind, error.message, { retryable: error.retryable, ...(error.status !== undefined ? { status: error.status } : {}), ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}) })
    this.code = code
    this.param = param
  }
}

/**
 * OpenAI's answer as the error the layers above act on. `status` is absent for a failure that arrived inside the
 * stream. A bare {"detail": …} from the route's admission has no code: it is classified by its status.
 */
export function planError(status: number | undefined, code: string, message: string, param: string, retryAfterMs?: number): ChatGptPlanError {
  const text = `${code ? `${code}: ` : ''}${message || (status !== undefined ? `HTTP ${status}` : 'the response failed')}${param ? ` (param ${param})` : ''}`
  const opts: { status?: number; retryAfterMs?: number; retryable?: boolean } = {}
  if (status !== undefined) opts.status = status
  if (retryAfterMs !== undefined) opts.retryAfterMs = retryAfterMs
  let error: LlmError
  if (code === USAGE_LIMIT_CODE) {
    // No reset time comes with it, and asking again does not bring usage back
    error = new LlmError('rate_limit', `${text}. The usage limit of the ChatGPT plan, or the one set for this app, is reached: see ${USAGE_URL}`, { ...opts, retryable: false })
  } else if (UNAVAILABLE_CODES.has(code)) error = new LlmError('overloaded', text, opts)
  else if (NOT_ALLOWED_CODES.has(code)) error = new LlmError('auth', text, opts)
  else if (code === UNSUPPORTED_CAPABILITY_CODE || code === 'subscription_sharing_route_not_supported') error = new LlmError('bad_request', text, opts)
  else if (code === 'context_length_exceeded' || CONTEXT_LENGTH_RE.test(text)) error = new LlmError('context_length', text, opts)
  else if (status !== undefined) error = classifyHttpError(status, text, code, retryAfterMs)
  else if (code === 'rate_limit_exceeded') error = new LlmError('rate_limit', text, opts)
  else if (code === 'insufficient_quota') error = new LlmError('rate_limit', text, { ...opts, retryable: false })
  else if (/invalid|unsupported/.test(code)) error = new LlmError('bad_request', text, opts)
  else error = new LlmError('server', text, opts)
  return new ChatGptPlanError(error, code, param)
}

function refused(refusal: HttpRefusal): LlmError {
  const root = asRecord(refusal.json)
  const error = asRecord(root?.error)
  const str = (v: unknown): string => (typeof v === 'string' ? v : '')
  const message = error ? str(error.message) : str(root?.detail) || str(root?.message) || refusal.text.trim().slice(0, 500)
  return planError(refusal.status, str(error?.code), message, str(error?.param), parseRetryAfter(refusal.headers))
}

/** A sign-in that cannot give a token, as the error the layers above act on. */
function authError(e: unknown): LlmError {
  if (e instanceof LlmError) return e
  if (!(e instanceof ChatGptAuthError)) return new LlmError('auth', e instanceof Error ? e.message : String(e), { cause: e })
  if (e.code === 'network') return new LlmError('network', e.message, { cause: e })
  // The token endpoint itself is in trouble: worth another try, and nothing is wrong with the sign-in
  if (e.status === 429) return new LlmError('rate_limit', e.message, { status: e.status, cause: e })
  if ((e.status !== undefined && e.status >= 500) || e.code === 'invalid_token_response' || e.code === 'jwks_unavailable') return new LlmError('server', e.message, { ...(e.status !== undefined ? { status: e.status } : {}), cause: e })
  const how = "open the panel's Settings → Models and sign in with ChatGPT"
  if (e.code === 'signed_out') return new LlmError('auth', `not signed in to ChatGPT: ${how}`, { cause: e })
  if (e.terminal) return new LlmError('auth', `the ChatGPT sign-in has ended (${e.code}): ${how} again`, { cause: e })
  return new LlmError('auth', `${e.message} (${e.code})`, { cause: e })
}

function accountOf(deps: AdapterDeps): ChatGptAccount {
  const account = deps.chatgptAccount ?? chatGptAccount()
  if (!account) throw new LlmError('auth', 'this process has no ChatGPT sign-in to use')
  return account
}

interface ChatGptOptions {
  effort: (typeof EFFORTS)[number] | undefined
  replayReasoning: boolean
}

function readOptions(config: ProviderConfig): ChatGptOptions {
  const o = config.options ?? {}
  return { effort: EFFORTS.find((v) => v === o.effort), replayReasoning: o.replayReasoning !== false }
}

/** What the route refused once and is not asked again in this process. */
interface Learnt {
  namespace: boolean
  cacheKeys: boolean
}

function createChatGptClient(config: ProviderConfig, deps: AdapterDeps): LlmClient {
  const options = readOptions(config)
  const learnt: Learnt = { namespace: false, cacheKeys: true }

  const build = (req: GenerateRequest): Record<string, unknown> =>
    buildResponsesBody(req, {
      model: config.model,
      opaqueProvider: CHATGPT_KIND,
      replayReasoning: options.replayReasoning,
      effort: options.effort,
      namespace: learnt.namespace ? TOOL_NAMESPACE : undefined,
      // One key for each system prompt: the requests of one line share it, and with it the cached prefix
      cacheKey: learnt.cacheKeys && req.system.length > 0 ? `aiplayer-${crypto.createHash('sha256').update(req.system).digest('hex').slice(0, 24)}` : undefined,
      extraBody: config.extraBody,
    })

  const send = async (account: ChatGptAccount, token: string, body: Record<string, unknown>, req: GenerateRequest): Promise<GenerateResult> => {
    const stream = new ResponsesStream()
    await postEvents({
      fetch: deps.fetch,
      url: `${CHATGPT_API}/responses`,
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${token}` },
      body,
      timeoutMs: requestTimeoutMs(config.timeoutMs, req.minTimeoutMs),
      signal: req.signal,
      onEvent: (event) => stream.take(event),
      refused,
    })
    if (stream.ending?.type === 'failed') throw planError(undefined, stream.ending.code, stream.ending.message, '')
    if (!stream.completed) throw new LlmError('network', 'the stream ended without response.completed')
    account.clearLimit()
    const { items } = stream.items()
    const reply = parseResponsesOutput(items, CHATGPT_KIND, stream.ending)
    const model = stream.completed.model
    return {
      message: { role: 'assistant', content: reply.content },
      stopReason: reply.stopReason,
      usage: responsesUsage(stream.completed),
      model: typeof model === 'string' && model.length > 0 ? model : config.model,
    }
  }

  return {
    async generate(req: GenerateRequest): Promise<GenerateResult> {
      const account = accountOf(deps)
      // OpenAI's recovery for a reached usage limit is to pause: nothing is sent for a few minutes after one
      const paused = account.pausedFor()
      if (paused) {
        throw new LlmError('rate_limit', `${paused.message} Requests are paused until ${new Date(paused.until).toISOString().slice(11, 16)} UTC; signing in again lifts the pause.`, { status: 429, retryable: false })
      }
      let token = await account.bearer().catch((e: unknown) => {
        throw authError(e)
      })
      let body = build(req)
      let refreshed = false
      let withoutReasoning = false
      for (;;) {
        try {
          return await send(account, token, withoutReasoning ? withoutReasoningItems(body) : body, req)
        } catch (e) {
          if (!(e instanceof ChatGptPlanError)) throw e
          if (e.status === 401 && !refreshed) {
            refreshed = true
            const rejected = token
            token = await account.bearerAfterRejection(rejected).catch((cause: unknown) => {
              throw authError(cause)
            })
            continue
          }
          // What this request sent decides, not what another one running beside it has learnt meanwhile
          const tools = Array.isArray(body.tools) ? body.tools : []
          if (e.code === UNSUPPORTED_CAPABILITY_CODE && e.param.startsWith('tools') && tools.length > 0 && asRecord(tools[0])?.type !== 'namespace') {
            learnt.namespace = true
            body = build(req)
            continue
          }
          if (e.status === 400 && body.prompt_cache_key !== undefined && `${e.param} ${e.message}`.includes('prompt_cache_key')) {
            learnt.cacheKeys = false
            body = build(req)
            continue
          }
          if (e.status === 400 && !withoutReasoning && hasReasoningItems(body) && REASONING_REFUSED_RE.test(e.message)) {
            withoutReasoning = true
            continue
          }
          if (e.code === USAGE_LIMIT_CODE && !account.pausedFor()) account.noteLimit(e.code, e.message)
          throw e
        }
      }
    },
  }
}

/** GET /v1/models with the sign-in's token: the account's own catalog, the entries meant for a picker. */
async function listChatGptModels(_config: ProviderConfig, deps: AdapterDeps & { signal?: AbortSignal }): Promise<RemoteModel[]> {
  const account = accountOf(deps)
  const ask = async (token: string): Promise<unknown> => {
    const { json } = await getJson({ fetch: deps.fetch, url: `${CHATGPT_API}/models`, headers: { authorization: `Bearer ${token}` }, timeoutMs: LIST_MODELS_TIMEOUT_MS, signal: deps.signal })
    return json
  }
  let json: unknown
  try {
    const token = await account.bearer()
    try {
      json = await ask(token)
    } catch (e) {
      if (!(e instanceof LlmError) || e.status !== 401) throw e
      json = await ask(await account.bearerAfterRejection(token))
    }
  } catch (e) {
    throw authError(e)
  }
  const root = asRecord(json) ?? {}
  const list = Array.isArray(root.models) ? root.models : Array.isArray(root.data) ? root.data : undefined
  if (!list) throw new LlmError('server', 'the response has no list of models')
  const models: RemoteModel[] = []
  for (const item of list) {
    const m = asRecord(item)
    if (!m) continue
    if (m.visibility !== undefined && m.visibility !== 'list') continue
    const id = typeof m.slug === 'string' && m.slug.length > 0 ? m.slug : typeof m.id === 'string' ? m.id : ''
    if (id.length === 0) continue
    models.push(typeof m.display_name === 'string' && m.display_name.length > 0 && m.display_name !== id ? { id, label: m.display_name } : { id })
  }
  return models
}

export const chatgpt: Adapter = {
  label: N_('ChatGPT (your ChatGPT plan, no API key)'),
  baseUrlExample: '',
  local: {
    name: 'ChatGPT',
    signIn: N_('Your ChatGPT plan, through Sign in with ChatGPT'),
    hint: N_(
      'No URL or key needed: requests use your own ChatGPT plan through OpenAI\'s "Sign in with ChatGPT". Add the provider, then sign in on its card.',
    ),
    account: CHATGPT_KIND,
  },
  extraBodyPlaceholder: '{"text": {"verbosity": "low"}}',
  extraBodyHint: N_('Responses API fields, e.g. {"text": {"verbosity": "low"}}. The output limit and the temperature are not sent: the ChatGPT plan route refuses them.'),
  options: [
    {
      key: 'effort',
      description: N_('How hard the model thinks (reasoning.effort). default leaves it to the model; a value the model does not take fails with what it does take'),
      type: 'enum',
      values: ['default', ...EFFORTS],
      default: 'default',
    },
    {
      key: 'replayReasoning',
      description: N_("Give the model's reasoning back in later requests, so that it goes on from it after a tool call"),
      type: 'boolean',
      default: true,
    },
  ],
  create: createChatGptClient,
  listModels: listChatGptModels,
}
