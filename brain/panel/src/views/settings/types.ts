// The brain's answers the Settings page reads: only the parts it uses. docs/BRAIN_SPEC.md ("Panel data API") has the
// full shapes.

import type { Pos } from '@/lib/game'
import type { Overview, WorldRef } from '@/lib/types'

// ── Models: GET /api/providers and every endpoint that returns it ──

export interface AdapterOption {
  key: string
  description: string
  type: 'boolean' | 'enum'
  values?: string[]
  default: string | boolean
  /** provider: one setting for the whole provider; model (or absent): each model has its own. */
  scope?: 'provider' | 'model'
}

export interface Adapter {
  kind: string
  label: string
  baseUrlExample: string
  /** Uses a subscription's own sign-in (Claude Code, ChatGPT): no URL and no key. */
  local?: boolean
  /** Of a local adapter: whose login it uses. */
  signIn?: string
  /** Of a local adapter: what to do before using it. */
  localHint?: string
  /** The sign-in is made on the panel: which account box the provider's card shows ('chatgpt', 'antigravity', 'claude-code'). */
  account?: string
  /** Example JSON placeholder shown in the "Extra request parameters" box. */
  extraBodyPlaceholder?: string
  /** Short hint shown under the "Extra request parameters" box. */
  extraBodyHint?: string
  /** True when this adapter ignores extraBody. */
  ignoresExtraBody?: boolean
  options: AdapterOption[]
}

export type Options = Record<string, unknown>

// ── The ChatGPT plan's sign-in: GET /api/chatgpt and every endpoint that returns it. Never a token ──

export interface ChatGptLogin {
  id: string
  state: 'pending' | 'exchanging' | 'done' | 'failed' | 'cancelled'
  /** While it waits: the page to open, the address the browser ends on, and its port. */
  url?: string
  redirect?: string
  port?: number
  /** The brain listens on that address on its own machine. */
  listening: boolean
  errorCode?: string
  error?: string
}

export interface ChatGptStatus {
  signedIn: boolean
  /** Signed in and allowed to use the plan. */
  planEnabled: boolean
  email: string
  consent: { agreedAt: string } | null
  welcomed: boolean
  /** An account was signed in here before: the next sign-in continues with it. */
  registered: { email: string } | null
  limit: { code: string; message: string; at: string } | null
  login: ChatGptLogin | null
  /** Who can direct the bot: each of them causes requests on the plan. */
  owners: string[]
  usageUrl: string
}

// ── The Antigravity CLI's sign-in: GET /api/antigravity and every endpoint that returns it. Never a token ──

/** A sign-in a command-line program on the brain's machine runs: it gives a page to open and takes a pasted code. */
export interface CliLogin {
  state: 'pending' | 'finishing' | 'failed'
  /** While it waits: the page to open. */
  url?: string
  error?: string
}

export interface AntigravityLimit {
  /** The models that share it. */
  group: string
  window: string
  /** 0 to 1. */
  remaining: number
  resetsAt?: string
}

export interface AntigravityStatus {
  /** The CLI was found on the machine the brain runs on. */
  installed: boolean
  signedIn: boolean
  account: string
  limits: AntigravityLimit[]
  login: CliLogin | null
}

// ── Claude Code's sign-in: GET /api/claude-code and every endpoint that returns it. Never a token ──

export interface ClaudeCodeStatus {
  /** The Claude Code executable is on the machine the brain runs on. */
  installed: boolean
  signedIn: boolean
  /** How it is signed in, as Claude Code names it: claude.ai, oauth_token, api_key, … */
  method: string
  /** The sign-in draws on a Claude subscription. */
  onPlan: boolean
  email: string
  plan: string
  login: CliLogin | null
}

export interface Model {
  id: string
  name: string
  label?: string
  maxOutputTokens?: number
  temperature?: number
  timeoutMs?: number
  extraBody?: Record<string, unknown>
  options?: Options
  vision?: boolean
  contextWindow?: number
}

/** A provider as the panel sees it: the key itself never comes back, only whether it is set and a mask. */
export interface Provider {
  id: string
  kind: string
  label: string
  baseUrl: string
  apiKeySet?: boolean
  apiKeyMasked?: string
  extraHeaders?: Record<string, string>
  options?: Options
  models: Model[]
}

export interface LineSelection {
  providerId: string
  modelId: string
  /** Only the helpers': not chosen separately, they use the talk line's. */
  followsTalk?: boolean
}

export interface ProviderState {
  providers: Provider[]
  activeProviderId: string
  activeModelId: string
  adapters: Adapter[]
  /** Which model each line uses (talk, work, helper); absent on brains with one line. */
  lines?: Record<string, LineSelection>
}

export interface ErrorInfo {
  kind: string
  status?: number
  message: string
}

/** POST /api/providers/test */
export interface TestResult {
  ok: boolean
  durationMs?: number
  model?: string
  reply?: string
  withPicture?: boolean
  error?: ErrorInfo
}

/** POST /api/providers/remote-models */
export interface RemoteModels {
  ok: boolean
  models?: { id: string; label?: string }[]
  error?: ErrorInfo
}

// ── Player and limits: GET/PUT /api/bot ──

export interface Limits {
  maxSteps: number
  talkMaxSteps?: number
  helperMaxSteps?: number
  dailyTokenLimit: number
  historyTokenThreshold: number
  talkHistoryTokenThreshold?: number
  memoryMaxChars: number
  toolResultMaxChars: number
  routineMinutes?: number
  routineMaxMinutes?: number
  [key: string]: number | boolean | undefined
}

export interface BotConfig {
  name: string
  /** The Minecraft account whose skin it wears; null (or absent on older brains) for the default skin. */
  skin?: { account: string } | null
  aliases: string[]
  owners: string[]
  wake: { mode: 'mention' | 'all' | string; conversationWindowSec: number }
  systemPrompt: string
  /** What it mainly does in its squad; absent on older brains. */
  job?: string
  limits: Limits
  presence?: { idleOffline: boolean; idleMinutes: number }
  environment?: { name: string; rules: string }
  language?: string
}

/**
 * What came of a new name or skin in the game (PUT /api/bot). applied: the game changed it, the same player (online:
 * it rejoined; rejoinError: it could not log back in). not_in_game: the game has no player by that name yet.
 * old_body: the game's mod is too old to change a player. disconnected: no game connected. renamed and skin (the
 * account, null for the default skin) say what was changed.
 */
export interface ProfileOutcome {
  state: 'applied' | 'not_in_game' | 'old_body' | 'disconnected'
  online?: boolean
  rejoinError?: string
  renamed?: { was: string; name: string }
  skin?: string | null
}

/** What is set once for the whole game server. timezone is an IANA name, empty for the host's zone, which hostTimezone names. */
export interface ServerSettings {
  timezone: string
  hostTimezone: string
}

export interface BotData {
  bot: BotConfig
  defaultPersona: string
  /** Its place in a squad; null (or absent on older brains) for a bot in none. */
  squadRole?: 'leader' | 'member' | null
  /** The world the game server has loaded, whose name and rules bot.environment holds; null (or absent on older brains) when the game's mod does not report it. */
  world?: WorldRef | null
  /** Absent on older brains, which read the host's clock. */
  server?: ServerSettings
  /** Only in a save's answer that changed the name or the skin. */
  game?: ProfileOutcome
}

// ── Game connection: GET /api/settings ──

export interface BridgeStatus {
  state: 'connected' | 'connecting' | 'unconfigured' | string
  address?: string
  hello?: { modVersion?: string; mcVersion?: string; protocol?: number | string }
  connectedAt?: number
  lastError?: string
}

export interface GameSettings {
  bridge: { port: number; tokenFile: string }
  effective: { host: string; port: number; tokenFile: string }
  overridden: { bridgePort?: boolean; bridgeTokenFile?: boolean; bridgeToken?: boolean }
  /** The game server started this brain and gave it the connection: nothing of it is set here. Absent on older brains. */
  managed?: boolean
  status: BridgeStatus
}

// ── History and reminders: from the overview ──

export interface HistorySize {
  turns: number
  hasSummary?: boolean
  estimatedTokens?: number
  threshold?: number
  summaryOf?: { from: number; to: number; turns: number }
}

export interface Reminder {
  id: string
  dueAt: number
  note: string
  line?: 'talk' | 'work'
}

/** POST /api/history/compact */
export interface CompactResult {
  applied?: boolean
  action: 'summarized' | 'nothing' | 'truncated' | 'dropped' | string
  summary?: string
  analysis?: string
  turns?: { from: number; to: number; count: number } | null
  kept?: number
  calls?: number
  inputChars?: number
  usage?: { inputTokens?: number; outputTokens?: number }
  ms?: number
  summaryChars?: number
  capChars?: number
  tokensBefore?: number
  tokensAfter?: number
  tidied?: { results: number; states: number; charsBefore: number; charsAfter: number }
  error?: string
}

/** The overview as this page reads it: the shared shape plus the parts only Settings uses. */
export type SettingsOverview = Overview & {
  bot?: { status?: { online?: boolean; dim?: number; block?: Pos; pos?: Pos; settings?: Record<string, unknown> } }
  server?: { tps?: number | null; isDay?: boolean; raining?: boolean; players?: { name: string; isBot?: boolean }[] }
  history?: HistorySize
  histories?: Record<string, HistorySize | null>
  reminders?: Reminder[]
}
