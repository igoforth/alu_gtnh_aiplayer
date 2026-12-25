// What the Settings tests share: a brain behind a stubbed fetch (requests recorded, answers set per test), the answers
// it gives (providers, the player's settings, an overview with two lines' histories), and a clean slate between tests.

import { afterEach, beforeEach, vi } from 'vitest'
import { panelStore } from '@/lib/data'
import { toastStore } from '@/lib/toast'
import type { StatusView } from '@/lib/types'
import { BOT_FORMS, botStore } from '@/views/settings/bot'
import { chatgptStore } from '@/views/settings/chatgpt'
import { compactRuns } from '@/views/settings/compact'
import { dropDraft } from '@/views/settings/forms'
import { FORM_DRAFT, providerStore, startEditing, testResults } from '@/views/settings/models-state'
import type { BotData, ChatGptStatus, CompactResult, ProviderState, SettingsOverview } from '@/views/settings/types'

export interface Request {
  method: string
  path: string
  body: unknown
}

/** Stubs fetch for every test in the file: `requests` holds what the page sent, `answer` says what the brain replies. */
export function mockBrain() {
  const brain = {
    requests: [] as Request[],
    answer: (_method: string, _path: string, _body: unknown): Response | Promise<Response> => Response.json({}),
    /** What the page sent, leaving out the reads. */
    writes: (): Request[] => brain.requests.filter((r) => r.method !== 'GET'),
  }
  beforeEach(() => {
    brain.requests = []
    brain.answer = () => Response.json({})
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      const path = url.replace(/^\/api/, '')
      const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined
      brain.requests.push({ method, path, body })
      return brain.answer(method, path, body)
    })
    resetSettings()
  })
  afterEach(() => vi.unstubAllGlobals())
  return brain
}

/** A refusal as the brain sends it. */
export const refusal = (status: number, message: string): Response => Response.json({ error: { code: 'bad_request', message } }, { status })

/** Forgets everything the Settings page keeps between visits: open forms, drafts, test results, runs, the toast. */
export function resetSettings(): void {
  startEditing(null)
  for (const id of [FORM_DRAFT, ...BOT_FORMS, 'game-bridge']) dropDraft(id)
  providerStore.set({ data: { providers: [], activeProviderId: '', activeModelId: '', adapters: [] }, loaded: false })
  testResults.set({})
  chatgptStore.set(null)
  botStore.set(null)
  compactRuns.set({})
  toastStore.set(null)
  panelStore.set({ status: null, overview: null, live: null, liveError: null, todo: null, error: null, lostAt: null, skew: 0 })
}

/** Two providers: an OpenAI-compatible one with one model, and an Anthropic one with a key and a provider-wide switch. */
export const providers = (): ProviderState => ({
  providers: [
    {
      id: 'p_openai0001',
      kind: 'openai-chat',
      label: 'Gateway',
      baseUrl: 'https://gateway.example.com/v1',
      apiKeySet: true,
      apiKeyMasked: 'sk-…wxyz',
      options: {},
      models: [{ id: 'm1', name: 'gpt-mini', options: { maxTokensField: 'max_tokens', systemRole: 'system', replayReasoning: false } }],
    },
    {
      id: 'p_anthro0002',
      kind: 'anthropic-messages',
      label: 'Official',
      baseUrl: 'https://api.anthropic.com',
      apiKeySet: true,
      apiKeyMasked: 'sk-ant-…abcd',
      options: { authStyle: 'bearer' },
      models: [{ id: 'm1', name: 'claude-big', label: 'Big', maxOutputTokens: 8000, options: { promptCaching: true, cacheConversation: false } }],
    },
  ],
  activeProviderId: 'p_anthro0002',
  activeModelId: 'm1',
  lines: {
    talk: { providerId: 'p_openai0001', modelId: 'm1' },
    work: { providerId: 'p_anthro0002', modelId: 'm1' },
    helper: { providerId: '', modelId: '', followsTalk: true },
  },
  adapters: [
    {
      kind: 'openai-chat',
      label: 'OpenAI-compatible (Chat Completions)',
      baseUrlExample: 'https://api.openai.com/v1',
      extraBodyPlaceholder: '{"reasoning_effort": "low"}',
      extraBodyHint: 'OpenAI-compatible request fields, e.g. {"reasoning_effort": "high"} or {"service_tier": "flex"}.',
      options: [
        {
          key: 'maxTokensField',
          description: 'Which field name sets the output limit',
          type: 'enum',
          values: ['max_tokens', 'max_completion_tokens'],
          default: 'max_tokens',
        },
        { key: 'systemRole', description: 'Which role sends the system prompt', type: 'enum', values: ['system', 'developer'], default: 'system' },
        { key: 'replayReasoning', description: 'Send the reasoning back', type: 'boolean', default: false },
      ],
    },
    {
      kind: 'anthropic-messages',
      label: 'Anthropic-compatible (Messages)',
      baseUrlExample: 'https://api.anthropic.com',
      extraBodyPlaceholder: '{"thinking": {"type": "enabled", "budget_tokens": 4096}}',
      extraBodyHint:
        'Anthropic Messages fields, e.g. {"thinking": {"type": "enabled", "budget_tokens": 4096}} or {"cache_control": {"type": "ephemeral", "ttl": "1h"}}. Do not use reasoning_effort here.',
      options: [
        {
          key: 'authStyle',
          description: 'Which request header carries the API key',
          type: 'enum',
          values: ['x-api-key', 'bearer'],
          default: 'x-api-key',
          scope: 'provider',
        },
        { key: 'promptCaching', description: 'Mark the system prompt for caching', type: 'boolean', default: true },
        { key: 'cacheConversation', description: 'Cache the conversation history too', type: 'boolean', default: false },
      ],
    },
    {
      kind: 'claude-code',
      label: 'Claude Code (Claude subscription, no API key)',
      baseUrlExample: '',
      local: true,
      signIn: 'The Claude subscription of Claude Code on this machine',
      localHint: 'No URL or key needed: run claude auth login first.',
      ignoresExtraBody: true,
      options: [],
    },
  ],
})

/** The providers plus one of the ChatGPT kind, whose card holds the sign-in. */
export const providersWithChatGpt = (): ProviderState => {
  const state = providers()
  state.providers.push({ id: 'p_chatgpt0003', kind: 'chatgpt', label: 'My plan', baseUrl: '', options: {}, models: [{ id: 'm1', name: 'gpt-a' }] })
  state.adapters.push({
    kind: 'chatgpt',
    label: 'ChatGPT (your ChatGPT plan, no API key)',
    baseUrlExample: '',
    local: true,
    signIn: 'Your ChatGPT plan, through Sign in with ChatGPT',
    localHint: 'No URL or key needed: add the provider, then sign in on its card.',
    account: 'chatgpt',
    options: [],
  })
  return state
}

/** The ChatGPT account as the brain reports it: signed out and nothing agreed to, unless said otherwise. */
export const chatgptStatus = (extra: Partial<ChatGptStatus> = {}): ChatGptStatus => ({
  signedIn: false,
  planEnabled: false,
  email: '',
  consent: null,
  welcomed: false,
  registered: null,
  limit: null,
  login: null,
  owners: ['Steve'],
  usageUrl: 'https://chatgpt.com/settings/usage',
  ...extra,
})

export const botData = (): BotData => ({
  bot: {
    name: 'Alu',
    aliases: ['alu', 'lulu'],
    owners: ['Steve'],
    wake: { mode: 'mention', conversationWindowSec: 300 },
    systemPrompt: '',
    limits: {
      maxSteps: 60,
      talkMaxSteps: 20,
      helperMaxSteps: 40,
      dailyTokenLimit: 0,
      historyTokenThreshold: 240000,
      talkHistoryTokenThreshold: 120000,
      memoryMaxChars: 4000,
      toolResultMaxChars: 20000,
    },
    presence: { idleOffline: false, idleMinutes: 5 },
    environment: { name: '', rules: '' },
    language: 'eng',
  },
  defaultPersona: 'You are {{name}}.',
  server: { timezone: '', hostTimezone: 'Etc/UTC' },
})

/** A two-line brain: the status names the lines, the overview carries each line's history. */
export function showTwoLines(): void {
  const agent = (id: string) => ({ agent: id, model: { state: 'idle' }, turn: null, pending: 0 })
  const status = { time: Date.now(), source: 'status', agents: [agent('talk'), agent('work')] } as unknown as StatusView
  const overview: SettingsOverview = {
    bridge: { state: 'connected' },
    histories: {
      talk: { turns: 0, estimatedTokens: 0, threshold: 120000 },
      work: { turns: 16, estimatedTokens: 30000, threshold: 240000, summaryOf: { from: 1, to: 2, turns: 2 } },
    },
    usage: { today: { calls: 3, inputTokens: 1200, outputTokens: 300 }, dailyTokenLimit: 0 },
    reminders: [],
  }
  panelStore.set((s) => ({ ...s, status, overview }))
}

/** What a trial write of the work line returns: every part of the result filled in, one part failed. */
export const trialResult = (): CompactResult => ({
  applied: false,
  action: 'summarized',
  turns: { from: 3, to: 20, count: 12 },
  kept: 4,
  calls: 2,
  inputChars: 50000,
  usage: { inputTokens: 12000, outputTokens: 2500 },
  ms: 65000,
  summaryChars: 6000,
  capChars: 8000,
  tokensBefore: 30000,
  tokensAfter: 9000,
  tidied: { results: 5, states: 2, charsBefore: 90000, charsAfter: 60000 },
  error: 'the second half timed out',
  summary: 'Handoff: we were building the furnace.',
  analysis: 'Draft: list what was built.',
})
