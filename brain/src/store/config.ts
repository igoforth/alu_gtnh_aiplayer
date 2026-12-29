// Configuration (secrets included). Stored as config.json in the data directory with mode 600.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ADAPTERS, isProviderKind } from '../llm/index.ts'
import type { Adapter, ProviderConfig, ProviderKind } from '../llm/index.ts'
import { FILE_MODE, readJson, writeJsonAtomic } from './files.ts'
import { CONTEXT_WINDOW_MAX, CONTEXT_WINDOW_MIN } from './context-window.ts'
import { SharedProviders, mapped, mergeProviders } from './providers.ts'
import type { SquadRole } from './squad.ts'
import { boolean, fields, isTrue, string, text, wholeFrom, withDefault } from '../fields.ts'
import { defined, errorText, isRecord, stringsOf, trimmedText } from '../util.ts'
import { N_, TextError, defaultLanguage, isLanguage, translator } from '../i18n/index.ts'
import type { Language } from '../i18n/index.ts'

// ── Tolerant reading: a field of the wrong type falls back to its default, so a config broken by hand-editing
// doesn't keep the process from starting ──

/** A number (or a string that is one) kept between min and max; fractions are rounded unless they are allowed. */
function amount(fallback: number, min: number, max: number, round = Math.round): (raw: unknown) => number {
  return (raw) => {
    const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw
    return typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(min, round(n))) : fallback
  }
}

/** Like amount, but absent when nothing was given. */
function optionalAmount(fallback: number, min: number, max: number): (raw: unknown) => number | undefined {
  const read = amount(fallback, min, max)
  return (raw) => (raw === undefined || raw === null || raw === '' ? undefined : read(raw))
}

const anyText = withDefault(string, '')
const trimmed = (max = Infinity) => (raw: unknown): string => trimmedText(raw, max)
const HOST = '127.0.0.1'
const host = (raw: unknown): string => trimmedText(raw, Infinity) || HOST

const NAMES_MAX = 50
function names(raw: unknown): string[] {
  const all = stringsOf(raw).map((s) => s.trim()).filter((s) => s.length > 0 && s.length <= 64)
  return [...new Set(all)].slice(0, NAMES_MAX)
}

function stringMap(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined
  const kept = Object.entries(raw).filter(([key, value]) => typeof value === 'string' && key.trim().length > 0)
  return kept.length > 0 ? Object.fromEntries(kept.map(([key, value]) => [key.trim(), value as string])) : undefined
}

const readPanel = fields({
  host,
  port: amount(28765, 0, 65535),
  /** The panel's access password, generated at random at the first start. */
  password: anyText,
  /** Used to sign session cookies. */
  sessionSecret: anyText,
})
export type PanelConfig = ReturnType<typeof readPanel>

/**
 * Defaults follow the production deployment: port 25590, and no default for the token file (it has to be configured
 * explicitly).
 */
export const DEFAULT_BRIDGE_PORT = 25590

const readBridge = fields({
  host,
  port: amount(DEFAULT_BRIDGE_PORT, 1, 65535),
  /** The token written directly; when empty, tokenFile is read. */
  token: trimmed(),
  /**
   * Path of the token file; relative paths are relative to brain/. When it and token are both empty nothing is
   * configured yet, and no connection is made.
   */
  tokenFile: trimmed(1000),
  requestTimeoutMs: amount(10_000, 500, 120_000),
})
export type BridgeConfig = ReturnType<typeof readBridge>

const readWake = fields({
  /**
   * mention: chat triggers only when its name is mentioned, or the talk line asked to hear that player's reply; all:
   * every chat message triggers.
   */
  mode: (raw): 'mention' | 'all' => (raw === 'all' ? 'all' : 'mention'),
  /**
   * How many seconds the talk line listens for a reply it asked to hear (say and whisper with listen); 0: it does not
   * listen. The key is from when this was a fixed window after every exchange, and stays so stored configs keep working.
   * 5 minutes by default: 60 seconds proved too short in practice, since it ignored answers without its name that came
   * a little over a minute later.
   */
  conversationWindowSec: amount(300, 0, 3600),
})
export type WakeConfig = ReturnType<typeof readWake>

/** The highest value the step limit per turn can be set to. */
export const MAX_STEPS_LIMIT = 500
/** The highest value the duration of a routine can be set to in minutes (seven days). */
export const ROUTINE_MINUTES_LIMIT = 7 * 24 * 60

const readLimitFields = fields({
  /**
   * How many model calls the work line may make per turn at most. Jobs of the kind "here is a goal, go and see to it"
   * involve looking up items and recipes, finding stock, fetching materials and crafting; dozens of steps in a turn
   * are common.
   */
  maxSteps: amount(60, 1, MAX_STEPS_LIMIT),
  /**
   * How many model calls the talk line may make per turn at most. Its turn is just answering a sentence, looking up a
   * few things and handing the job over.
   */
  talkMaxSteps: amount(20, 1, MAX_STEPS_LIMIT),
  /**
   * How many model calls each helper sent off by the talk line may make at most (at the limit it gets one more
   * chance, without tools, to write its reply). A helper thinks about one thing: going through recipes layer by layer
   * and checking stock takes twenty or thirty steps, and designing a building takes several programs, looking at the
   * draft, changing it and looking again.
   */
  helperMaxSteps: amount(40, 1, MAX_STEPS_LIMIT),
  /** Daily token limit (input minus cache reads, plus output, both lines together); 0 means unlimited. */
  dailyTokenLimit: amount(0, 0, 1_000_000_000),
  /**
   * The work line's history is compacted when its context (prompt, tool list and history, calibrated with the input
   * tokens the model API reported) exceeds this. Most models now have a context of a million tokens, and each
   * compaction rewrites the whole prompt cache and loses details, so this is generous.
   */
  historyTokenThreshold: amount(240_000, 2000, 2_000_000),
  /**
   * The talk line's history is compacted when its estimated tokens exceed this. Its context holds only conversation,
   * things it looked up and the work line's reports, and compacting more often keeps its replies fast: half.
   */
  talkHistoryTokenThreshold: amount(120_000, 2000, 2_000_000),
  /**
   * Past the threshold, the handoff note is written in the background (one switch for both lines, on by default):
   * during the minute or two it takes, the line goes on taking turns, and the note is swapped in before the next turn
   * starts once it has returned.
   * When off, it is written in place at the end of a turn, and the next turn waits until it is written: on production
   * the talk line was blocked for 90–194 seconds each time (players who spoke waited a minute or two), and the work
   * line for 107–660 seconds.
   */
  backgroundCompaction: withDefault(boolean, true),
  /** Limit on the total length of memory (characters). */
  memoryMaxChars: amount(4000, 200, 100_000),
  /** Limit on the length of a single tool result (characters). */
  toolResultMaxChars: amount(20_000, 500, 100_000),
  /**
   * How many minutes a routine (a background program it wrote) may run at most when it doesn't say. Routines have no
   * limit on the number of calls (hauling over ten thousand items in one go takes thousands); they are kept in check
   * by duration, consecutive failures and being stoppable at any time.
   */
  routineMinutes: amount(120, 1, ROUTINE_MINUTES_LIMIT),
  /** How many minutes a routine gets at most when it asks for a duration itself. */
  routineMaxMinutes: amount(720, 1, ROUTINE_MINUTES_LIMIT),
})
export type LimitsConfig = ReturnType<typeof readLimitFields>

function readLimits(raw: unknown): LimitsConfig {
  const limits = readLimitFields(raw)
  // The maximum can't be shorter than the default
  return { ...limits, routineMaxMinutes: Math.max(limits.routineMaxMinutes, limits.routineMinutes) }
}
export const DEFAULT_LIMITS = readLimits({})

/**
 * The shortest and longest wait in minutes before going offline automatically (3 seconds at the shortest: that is for
 * tests, nobody would normally set it so short).
 */
export const PRESENCE_MINUTES_MIN = 0.05
export const PRESENCE_MINUTES_MAX = 24 * 60

/**
 * Automatic login and logout: with no real person on the server and nothing on its hands, it goes offline by itself
 * after a while; it comes back when a real person joins, a command is sent from the panel, or a reminder comes due.
 */
const readPresence = fields({
  /** Whether it is on. Off by default. */
  idleOffline: isTrue,
  /** How many minutes without real people and without anything to do before going offline (fractions allowed). */
  idleMinutes: amount(5, PRESENCE_MINUTES_MIN, PRESENCE_MINUTES_MAX, (n) => n),
})

export const ENVIRONMENT_NAME_MAX_CHARS = 40
export const ENVIRONMENT_RULES_MAX_CHARS = 4000

/**
 * Which server this instance is connected to: the name the owner gave it ("test server", "production"), and the rules
 * they wrote for it (free text, may be empty).
 * It is a setting of this instance, not part of its memory: another server has its own. It is given to it as written
 * in every turn's prompt.
 */
const readEnvironment = fields({ name: trimmed(ENVIRONMENT_NAME_MAX_CHARS), rules: trimmed(ENVIRONMENT_RULES_MAX_CHARS) })

/**
 * A skin taken from a Minecraft account: the account's name as Mojang gives it, and the signed `textures` property
 * the body hands to the game (bot.spawn, bot.profile). It is a copy: the account changing its skin later does not
 * change this one.
 */
export interface BotSkin {
  account: string
  value: string
  signature: string
}

/** The same limits the body puts on a skin (BotManager.validSkin). */
export const SKIN_VALUE_MAX_CHARS = 16_000
export const SKIN_SIGNATURE_MAX_CHARS = 2000

/** The same limits the body puts on a squad member's job and speaking style (squad.start). */
export const JOB_MAX_CHARS = 600
export const STYLE_MAX_CHARS = 2000

/**
 * Player names: 1–16 characters without whitespace, slashes, backslashes and §. On servers without online-mode
 * authentication they can be Chinese; the same rule as the body's (the mod).
 */
export function isValidPlayerName(name: string): boolean {
  return /^[^\s/\\§]{1,16}$/u.test(name)
}

/** A Minecraft account's name: 1–16 letters, digits or underscores. */
export function isAccountName(name: string): boolean {
  return /^[A-Za-z0-9_]{1,16}$/.test(name)
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/** A skin as saved, or null when any part of it is missing or out of shape (then it wears the default one). */
export function sanitizeSkin(v: unknown): BotSkin | null {
  if (!isRecord(v)) return null
  const account = trimmedText(v.account, Infinity)
  const value = trimmedText(v.value, Infinity)
  const signature = trimmedText(v.signature, Infinity)
  if (!isAccountName(account)) return null
  if (!BASE64.test(value) || value.length > SKIN_VALUE_MAX_CHARS) return null
  if (!BASE64.test(signature) || signature.length > SKIN_SIGNATURE_MAX_CHARS) return null
  return { account, value, signature }
}

const DEFAULT_NAME = 'Alu'

const readBot = fields({
  name: (raw): string => {
    const name = trimmedText(raw, Infinity)
    return isValidPlayerName(name) ? name : DEFAULT_NAME
  },
  /** The skin it wears in the game; null for the default one. */
  skin: sanitizeSkin,
  aliases: names,
  /** Owner list. When not empty, only players on it can give orders. */
  owners: names,
  /**
   * The talk line's speaking style (the part the owner changes on the panel); an empty string means the default. The
   * field name dates from before the split into two lines.
   */
  systemPrompt: (raw) => anyText(raw).slice(0, 20_000),
  /** What it mainly does in its squad, in a sentence or two; empty for none. Its prompt shows it to a member of a squad. */
  job: trimmed(JOB_MAX_CHARS),
  wake: readWake,
  limits: readLimits,
  /**
   * true after "bring online" is pressed on the panel, false after "take offline". Decides whether to call the bot
   * out when the bridge connects.
   */
  wantOnline: isTrue,
  environment: readEnvironment,
  presence: readPresence,
  /**
   * It is offline automatically right now (with presence.idleOffline on, it went offline by itself when nobody was
   * there and nothing was to be done). Cleared whenever the owner brings it online or takes it offline by hand. Not a
   * setting but recorded state.
   */
  awayIdle: isTrue,
  /** The language the bot reads and speaks: prompts, manuals, tool results, game names. */
  language: (raw): Language => (isLanguage(raw) ? raw : defaultLanguage()),
})
export type BotConfig = ReturnType<typeof readBot>

const readContextWindow = optionalAmount(CONTEXT_WINDOW_MIN, CONTEXT_WINDOW_MIN, CONTEXT_WINDOW_MAX)

const readModelSettings = fields({
  maxOutputTokens: optionalAmount(4096, 1, 1_000_000),
  temperature: (raw) => (typeof raw === 'number' && Number.isFinite(raw) ? Math.min(2, Math.max(0, raw)) : undefined),
  timeoutMs: optionalAmount(120_000, 1000, 3_600_000),
  /** Shallow-merged into the request body: parameters about thinking (reasoning_effort, thinking, …) go here. */
  extraBody: (raw) => (isRecord(raw) && Object.keys(raw).length > 0 ? raw : undefined),
  /**
   * This model can see images: when on, images it wants to look at (rough pictures, ones the owner uploaded) are
   * really sent to it; when off (the default), only a text description is given.
   */
  vision: (raw): boolean | undefined => (raw === true ? true : undefined),
  /**
   * How many tokens this model's context holds, when that is less than the limits assume (a locally hosted model:
   * what the server was started with, e.g. Ollama's num_ctx). With it set, the history threshold, the size of a tool
   * result and the call that writes a handoff note are held to what fits (agent/window.ts). Absent: the configured
   * limits are used as they are.
   */
  contextWindow: (raw) => (raw === 0 ? undefined : readContextWindow(raw)),
})

/** A model under a provider, and the settings that belong to the model. */
export interface ModelConfig extends ReturnType<typeof readModelSettings> {
  /** Unique within the provider. */
  id: string
  /** The model name sent to the API. */
  name: string
  /**
   * A name for people to read; when it is an empty string the model name is shown. The same model can be saved twice
   * (say, with thinking on and off), and this tells them apart.
   */
  label: string
  /** Adapter options that belong to the model (see each adapter's file). */
  options?: Record<string, unknown>
}

/** A model service: API type, address, key, and the models under it. */
export interface StoredProvider {
  id: string
  label: string
  kind: ProviderKind
  baseUrl: string
  apiKey: string
  extraHeaders?: Record<string, string>
  /** Adapter options that belong to the provider (for example which header the key goes in). */
  options?: Record<string, unknown>
  models: ModelConfig[]
}

export interface BrainConfig {
  /**
   * 3: the talk line and the work line each choose a model (docs/TALK_WORK.md). 2 is the format with a single line
   * and a single model chosen; 1 is the old format with one model per provider.
   * Older ones are converted to 3 automatically when read, and a copy of the original file is kept.
   */
  version: 3
  panel: PanelConfig
  bridge: BridgeConfig
  bot: BotConfig
  providers: StoredProvider[]
  /**
   * id of the provider the work line uses; an empty string means none is chosen yet. (The field name dates from when
   * there was a single line.)
   */
  activeProviderId: string
  /** Which model under this provider the work line uses; an empty string means it has no models yet. */
  activeModelId: string
  /** The provider and model the talk line uses. Old configs don't have them: the same as the work line's. */
  talkProviderId: string
  talkModelId: string
  /**
   * The provider and model used by helpers the talk line sends off. An empty string (an old config, nothing chosen,
   * or the chosen provider is gone) means the talk line's are used; the talk line's id isn't stored, so that it
   * follows when the talk line changes model.
   */
  helperProviderId: string
  helperModelId: string
  /**
   * Directory of the local packdata (quest book, item table); relative paths are relative to brain/, and an empty
   * string means the default packdata.
   */
  packdataDir: string
}

/**
 * The squad this bot is in: the folder its brains share (relative to brain/) and its role. Whoever starts the brain
 * says so in its environment (AIPLAYER_SQUAD_DIR, AIPLAYER_SQUAD_ROLE); it is not a setting.
 */
export interface SquadConfig {
  dir: string
  role: SquadRole
}

/** Default location of the local packdata (relative to brain/). */
export const DEFAULT_PACKDATA_DIR = 'packdata'

/** The current version of the config file. */
export const CONFIG_VERSION = 3

export function defaultConfig(): BrainConfig {
  return normalizeConfig({})
}

/** What bot.spawn is given to bring this bot in: its name, and the skin it wears when it has one. */
export function spawnParams(bot: Pick<BotConfig, 'name' | 'skin'>): { name: string; skin?: { value: string; signature: string } } {
  return { name: bot.name, ...(bot.skin ? { skin: { value: bot.skin.value, signature: bot.skin.signature } } : {}) }
}

/** Which of the adapter's options belong to the provider (the rest belong to the model). */
function providerOptionKeys(kind: ProviderKind): Set<string> {
  const adapter: Adapter = ADAPTERS[kind]
  return new Set(adapter.options.filter((o) => o.scope === 'provider').map((o) => o.key))
}

function pickOptions(raw: unknown, keep: (key: string) => boolean): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined
  const out = Object.fromEntries(Object.entries(raw).filter(([key]) => keep(key)))
  return Object.keys(out).length > 0 ? out : undefined
}

export function isValidModelId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,40}$/.test(id)
}

/** The model's name for people to read. */
export function modelDisplayName(model: Pick<ModelConfig, 'name' | 'label'>): string {
  return model.label.length > 0 ? model.label : model.name
}

/**
 * Brings a model config from a file or the panel into valid shape. Throws an Error (with a message for people to
 * read) when it is invalid.
 * kind is the API type of its provider: it decides which options are its own.
 */
export function sanitizeModel(raw: unknown, kind: ProviderKind): ModelConfig {
  if (!isRecord(raw)) throw new TextError(N_('A model config must be an object'))
  const id = trimmedText(raw.id, Infinity)
  if (!isValidModelId(id)) throw new TextError(N_('The model id is not valid'))
  const name = trimmedText(raw.name, Infinity)
  if (name.length === 0) throw new TextError(N_('The model name cannot be empty'))
  if (name.length > 200) throw new TextError(N_('The model name is too long'))
  const label = trimmedText(raw.label, 60)
  const providerKeys = providerOptionKeys(kind)
  const options = pickOptions(raw.options, (key) => !providerKeys.has(key))
  return { id, name, label: label === name ? '' : label, ...readModelSettings(raw), ...(options ? { options } : {}) }
}

/**
 * Brings a provider config from a file or the panel into valid shape. Throws an Error (with a message for people to
 * read) when it is invalid.
 * "An empty key means no change" isn't handled here; that is the semantics of the panel's endpoint.
 *
 * Two forms are accepted:
 * - the current one: models is the list of models under it;
 * - the old one (one model per provider): model is the model name, and the output limit, temperature, timeout, extra
 *   request parameters and options hang directly on the provider.
 *   This is converted into "the first model under this provider", and settings that belong to the model move along.
 * lenient: skip an invalid model instead of rejecting the whole entry (used when reading the config file, so one slip
 * doesn't lose a whole provider with its key).
 */
export function sanitizeProvider(raw: unknown, opts: { lenient?: boolean } = {}): StoredProvider {
  if (!isRecord(raw)) throw new TextError(N_('A provider config must be an object'))
  const id = trimmedText(raw.id, Infinity)
  if (!isValidModelId(id)) throw new TextError(N_('The provider id is not valid'))
  if (!isProviderKind(raw.kind)) throw new TextError(N_('Unsupported interface kind: {{kind}}'), { kind: String(raw.kind) })
  const kind = raw.kind
  // A local adapter (Claude Code, ChatGPT) has no address and no key: it has a sign-in of its own.
  const local = (ADAPTERS[kind] as Adapter).local
  const baseUrl = local ? '' : trimmedText(raw.baseUrl, Infinity)
  let host = local?.name ?? ''
  if (!local) {
    const url = URL.parse(baseUrl)
    if (!url) throw new TextError(N_('The service URL is not a valid URL'))
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TextError(N_('The service URL must start with http:// or https://'))
    host = url.host
  }

  const models: ModelConfig[] = []
  const addModel = (rawModel: unknown): void => {
    try {
      const model = sanitizeModel(rawModel, kind)
      if (models.some((m) => m.id === model.id)) throw new TextError(N_('Two models have the id {{id}}'), { id: model.id })
      models.push(model)
    } catch (e) {
      if (!opts.lenient) throw e
      console.error(`[config] ignoring an invalid model of provider ${id}: ${errorText(e)}`)
    }
  }
  if (Array.isArray(raw.models)) {
    for (const m of raw.models) addModel(m)
  } else if (raw.model !== undefined) {
    // Old format: the whole entry is one model
    addModel({ id: 'm1', name: raw.model, maxOutputTokens: raw.maxOutputTokens, temperature: raw.temperature, timeoutMs: raw.timeoutMs, extraBody: raw.extraBody, options: raw.options })
  }

  const providerKeys = providerOptionKeys(kind)
  return defined({
    id,
    label: trimmedText(raw.label, 60) || models[0]?.name || host,
    kind,
    baseUrl,
    apiKey: local ? '' : trimmedText(raw.apiKey, Infinity),
    models,
    extraHeaders: stringMap(raw.extraHeaders),
    options: pickOptions(raw.options, (key) => providerKeys.has(key)),
  })
}

/** Whether this is a provider config in the old format (one model per provider). */
function isLegacyProvider(raw: unknown): boolean {
  return isRecord(raw) && !Array.isArray(raw.models) && raw.model !== undefined
}

/** A provider plus one of its models → the "one API, one model" config the model call layer wants. */
export function resolveModel(provider: StoredProvider, model: ModelConfig): ProviderConfig {
  const { models: _models, options: shared, ...service } = provider
  // contextWindow is for the limits of the line that uses the model, not for the client that calls it
  const { id: _id, label: _label, contextWindow: _window, name, options, ...settings } = model
  return { ...service, model: name, ...settings, ...(shared || options ? { options: { ...shared, ...options } } : {}) }
}

/** What a file holds as providers, each made valid; one that cannot be is left out and said. */
export function readProviders(raw: unknown): StoredProvider[] {
  const providers: StoredProvider[] = []
  for (const p of Array.isArray(raw) ? raw : []) {
    try {
      const clean = sanitizeProvider(p, { lenient: true })
      if (!providers.some((x) => x.id === clean.id)) providers.push(clean)
    } catch (e) {
      console.error(`[config] ignoring an invalid provider config: ${errorText(e)}`)
    }
  }
  return providers
}

export function normalizeConfig(raw: unknown): BrainConfig {
  const from = isRecord(raw) ? raw : {}
  const providers = readProviders(from.providers)
  const chosen = (id: unknown) => providers.find((p) => p.id === id)
  const modelOf = (provider: StoredProvider | undefined, id: unknown) => provider?.models.find((m) => m.id === id)
  // If the provider in use is gone, the first one is used; if the model in use is no longer under it, its first model
  // is used (empty when it has none). It never jumps to another provider by itself.
  const active = chosen(from.activeProviderId) ?? providers[0]
  const activeModel = modelOf(active, from.activeModelId) ?? active?.models[0]
  // The talk line's: when nothing was chosen (old config) or the chosen provider is gone, the same as the work line's
  const talkPicked = chosen(from.talkProviderId)
  const talk = talkPicked ?? active
  const talkModel = modelOf(talk, from.talkModelId) ?? (talkPicked ? talkPicked.models[0] : activeModel)
  // The helpers': if the chosen provider is gone it is "not chosen" (the talk line's is used); if the provider is
  // there but the model was deleted, its first one is used
  const helper = chosen(from.helperProviderId)
  const helperModel = modelOf(helper, from.helperModelId) ?? helper?.models[0]
  const bot = readBot(from.bot)
  return {
    version: CONFIG_VERSION,
    panel: readPanel(from.panel),
    bridge: readBridge(from.bridge),
    // Being offline automatically only makes sense while the owner wants it online
    bot: { ...bot, awayIdle: bot.awayIdle && bot.wantOnline },
    providers,
    activeProviderId: active?.id ?? '',
    activeModelId: activeModel?.id ?? '',
    talkProviderId: talk?.id ?? '',
    talkModelId: talkModel?.id ?? '',
    helperProviderId: helper && helperModel ? helper.id : '',
    helperModelId: helperModel?.id ?? '',
    packdataDir: trimmedText(from.packdataDir, 1000),
  }
}

/** Overrides from environment variables, which take precedence over the config file and aren't written back to it. */
export interface ConfigOverrides {
  panelHost?: string
  panelPort?: number
  bridgeHost?: string
  bridgePort?: number
  bridgeToken?: string
  bridgeTokenFile?: string
  packdataDir?: string
  squad?: SquadConfig
  /**
   * The folder a squad's bots share, when this bot is in one: the providers and their models are kept there, once
   * for all of them (store/providers.ts), and this bot's own file keeps only which of them its lines use.
   */
  providersDir?: string
}

export function overridesFromEnv(env: NodeJS.ProcessEnv): ConfigOverrides {
  const port = (v: string | undefined) => (v?.trim() && Number(v) <= 65535 ? wholeFrom(0)(Number(v)) : undefined)
  const squadDir = env.AIPLAYER_SQUAD_DIR?.trim()
  const role: SquadRole = env.AIPLAYER_SQUAD_ROLE === 'leader' ? 'leader' : 'member'
  return defined({
    panelHost: text(env.AIPLAYER_PANEL_HOST),
    panelPort: port(env.AIPLAYER_PANEL_PORT),
    bridgeHost: text(env.AIPLAYER_BRIDGE_HOST),
    bridgePort: port(env.AIPLAYER_BRIDGE_PORT),
    bridgeToken: text(env.AIPLAYER_BRIDGE_TOKEN),
    bridgeTokenFile: text(env.AIPLAYER_BRIDGE_TOKEN_FILE),
    packdataDir: text(env.AIPLAYER_PACKDATA),
    squad: squadDir ? { dir: squadDir, role } : undefined,
  })
}

export class ConfigStore {
  readonly file: string
  /** Whether this start has just generated the panel password (decides whether to print it). */
  readonly passwordGenerated: boolean
  /**
   * What was done when this start upgraded an old config to the current format and the owner should know (main puts
   * it into the activity log).
   * So far there is only one thing: a persona the owner had changed was cleared (it was the whole core prompt from
   * before the split into two lines and can't serve as a "speaking style"), and which backup has the original.
   * Written in the bot's language from the config just read, since the log keeps them as text.
   */
  readonly upgradeNotes: string[] = []
  private config: BrainConfig
  private readonly overrides: ConfigOverrides
  private readonly listeners = new Set<(config: BrainConfig) => void>()

  constructor(dataDir: string, overrides: ConfigOverrides = {}) {
    this.file = path.join(dataDir, 'config.json')
    this.overrides = overrides
    const raw = readJson(this.file)
    this.config = normalizeConfig(raw)
    let dirty = raw === undefined
    if (overrides.providersDir) dirty = this.shareProviders(overrides.providersDir, raw) || dirty
    // Old format: convert it and write it back. A copy of the original file is kept first, in case one has to go back
    // to an old version of the brain.
    // 1 (one model per provider) is kept as .v1.bak; 2 (a single line, a single model chosen) as .v2.bak.
    if (isRecord(raw) && raw.version !== CONFIG_VERSION) {
      dirty = true
      const legacy = Array.isArray(raw.providers) && raw.providers.some(isLegacyProvider)
      const backup = `${this.file}.${legacy ? 'v1' : 'v2'}.bak`
      let kept = false
      try {
        fs.copyFileSync(this.file, backup)
        fs.chmodSync(backup, FILE_MODE)
        kept = true
        console.log(
          legacy
            ? `[config] the providers were in the old format (one model per provider) and are converted to the new one; the original file is kept at ${backup}`
            : `[config] the config was in the single-line format: added the talk line's model and limits (the same as chosen before); the original file is kept at ${backup}`,
        )
      } catch (e) {
        console.error(`[config] could not back up the old config: ${errorText(e)}`)
      }
      // A persona the owner had changed is the whole core prompt (it says things like "speak with say" and "work
      // through tasks"): this field is now only the talk line's speaking style, and using it as it is would have the
      // talk line read many things that no longer hold. Clear it and use the default style; the original is in the
      // backup (if no copy could be kept, leave it alone).
      const oldPersona = isRecord(raw.bot) && typeof raw.bot.systemPrompt === 'string' ? raw.bot.systemPrompt.trim() : ''
      if (oldPersona.length > 0 && kept) {
        this.config.bot.systemPrompt = ''
        const lost =
          oldPersona.length === 1
            ? N_('Config upgrade: the persona prompt edited on the panel was the whole core prompt from before the split into a talk line and a work line, and cannot serve as the talk line\'s "speaking style", so it was cleared and the default style is used. The original (1 character) is kept in bot.systemPrompt in {{backup}}; you can put the parts you want back into the speaking style on the panel.')
            : N_('Config upgrade: the persona prompt edited on the panel was the whole core prompt from before the split into a talk line and a work line, and cannot serve as the talk line\'s "speaking style", so it was cleared and the default style is used. The original ({{count}} characters) is kept in bot.systemPrompt in {{backup}}; you can put the parts you want back into the speaking style on the panel.')
        this.upgradeNotes.push(translator('agent', this.config.bot.language)(lost, { count: oldPersona.length, backup }))
      }
    }
    this.passwordGenerated = this.config.panel.password.length === 0
    if (this.passwordGenerated) {
      this.config.panel.password = crypto.randomBytes(18).toString('base64url')
      dirty = true
    }
    if (this.config.panel.sessionSecret.length === 0) {
      this.config.panel.sessionSecret = crypto.randomBytes(32).toString('base64url')
      dirty = true
    }
    if (dirty) this.save()
  }

  private shared: SharedProviders | undefined
  /** The shared providers this config was last made from. */
  private sharedSeen: StoredProvider[] | undefined

  /**
   * Takes the providers from the squad's folder from now on. Providers this bot's own file still holds are brought
   * in there first, with a copy of the file kept, and what its lines had chosen follows them. Returns whether the
   * bot's own file has to be written again.
   */
  private shareProviders(dir: string, raw: unknown): boolean {
    fs.mkdirSync(dir, { recursive: true })
    const shared = new SharedProviders(dir, readProviders)
    this.shared = shared
    const own = this.config.providers
    // What the file said was chosen, before it was held against the providers the file itself has
    const from = isRecord(raw) ? raw : {}
    const asked = (key: string) => (typeof from[key] === 'string' ? (from[key] as string) : '')
    const chosen = {
      active: { providerId: asked('activeProviderId'), modelId: asked('activeModelId') },
      talk: { providerId: asked('talkProviderId'), modelId: asked('talkModelId') },
      helper: { providerId: asked('helperProviderId'), modelId: asked('helperModelId') },
    }
    const merged = shared.exclusively(() => {
      const result = mergeProviders(shared.get(), own)
      if (result.changed) shared.set(result.providers)
      return result
    })
    if (own.length > 0) {
      const backup = `${this.file}.own-providers.bak`
      try {
        if (!fs.existsSync(backup)) {
          fs.copyFileSync(this.file, backup)
          fs.chmodSync(backup, FILE_MODE)
        }
        console.log(`[config] the providers are now kept once for the squad in ${dir}; this bot's own were brought in there, and its file as it was is kept at ${backup}`)
      } catch (e) {
        console.error(`[config] could not back up the config before its providers moved: ${errorText(e)}`)
      }
    }
    const active = mapped(merged.map, chosen.active.providerId, chosen.active.modelId)
    const talk = mapped(merged.map, chosen.talk.providerId, chosen.talk.modelId)
    const helper = mapped(merged.map, chosen.helper.providerId, chosen.helper.modelId)
    this.sharedSeen = shared.get()
    this.config = normalizeConfig({
      ...this.config,
      providers: this.sharedSeen,
      activeProviderId: active.providerId,
      activeModelId: active.modelId,
      talkProviderId: talk.providerId,
      talkModelId: talk.modelId,
      helperProviderId: helper.providerId,
      helperModelId: helper.modelId,
    })
    return own.length > 0
  }

  /**
   * Takes up the providers another bot's panel has changed since they were last read. Returns whether they had
   * changed. main calls this every few seconds; a change tells the listeners, as one made here does.
   */
  refreshProviders(): boolean {
    if (!this.shared) return false
    const now = this.shared.get()
    if (now === this.sharedSeen) return false
    this.sharedSeen = now
    this.config = normalizeConfig({ ...this.config, providers: now })
    this.tell()
    return true
  }

  private tell(): void {
    for (const fn of this.listeners) {
      try {
        fn(this.config)
      } catch (e) {
        console.error('[config] listener failed:', e)
      }
    }
  }

  /** The current config. Treat it as read-only; changes go through update. */
  get(): BrainConfig {
    return this.config
  }

  /** Changes the config and saves it. If mutate throws, nothing changes. */
  update(mutate: (draft: BrainConfig) => void): BrainConfig {
    // A change made on another bot's panel a moment ago is the state this one is made on
    if (this.shared && this.shared.get() !== this.sharedSeen) {
      this.sharedSeen = this.shared.get()
      this.config = normalizeConfig({ ...this.config, providers: this.sharedSeen })
    }
    const draft = structuredClone(this.config)
    mutate(draft)
    const next = normalizeConfig(draft)
    // These two may not be tidied into being empty
    next.panel.password = next.panel.password || this.config.panel.password
    next.panel.sessionSecret = next.panel.sessionSecret || this.config.panel.sessionSecret
    this.config = next
    this.save()
    this.tell()
    return next
  }

  onChange(fn: (config: BrainConfig) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  /**
   * Which provider and model this line uses now; undefined when nothing is configured yet or the chosen provider has
   * no models.
   */
  lineSelection(line: 'talk' | 'work'): { provider: StoredProvider; model: ModelConfig } | undefined {
    const { talkProviderId, talkModelId, activeProviderId, activeModelId } = this.config
    return line === 'talk' ? this.selection(talkProviderId, talkModelId) : this.selection(activeProviderId, activeModelId)
  }

  private selection(providerId: string, modelId: string): { provider: StoredProvider; model: ModelConfig } | undefined {
    const provider = this.config.providers.find((p) => p.id === providerId)
    const model = provider?.models.find((m) => m.id === modelId)
    return provider && model ? { provider, model } : undefined
  }

  /** The call config of the model this line uses (the provider's address and key plus the model's own settings). */
  lineProvider(line: 'talk' | 'work'): ProviderConfig | undefined {
    const active = this.lineSelection(line)
    return active ? resolveModel(active.provider, active.model) : undefined
  }

  /** The provider and model the owner chose for helpers; undefined when none was (helpers then use the talk line's). */
  helperSelection(): { provider: StoredProvider; model: ModelConfig } | undefined {
    return this.selection(this.config.helperProviderId, this.config.helperModelId)
  }

  /** The call config of the model chosen for helpers; undefined when none was. */
  helperProvider(): ProviderConfig | undefined {
    const picked = this.helperSelection()
    return picked ? resolveModel(picked.provider, picked.model) : undefined
  }

  /** Which provider and model the work line uses (with a single line, this is simply "the one in use"). */
  activeSelection(): { provider: StoredProvider; model: ModelConfig } | undefined {
    return this.lineSelection('work')
  }

  /** The call config of the model the work line uses. */
  activeProvider(): ProviderConfig | undefined {
    return this.lineProvider('work')
  }

  /** The address the panel actually listens on (environment variables take precedence). */
  panelAddress(): { host: string; port: number } {
    return {
      host: this.overrides.panelHost ?? this.config.panel.host,
      port: this.overrides.panelPort ?? this.config.panel.port,
    }
  }

  /**
   * Which entries are currently overridden by environment variables (changing them on the panel has no effect, and
   * people have to be told).
   */
  overridden(): { panelHost: boolean; panelPort: boolean; bridgeHost: boolean; bridgePort: boolean; bridgeToken: boolean; bridgeTokenFile: boolean } {
    const o = this.overrides
    return {
      panelHost: o.panelHost !== undefined,
      panelPort: o.panelPort !== undefined,
      bridgeHost: o.bridgeHost !== undefined,
      bridgePort: o.bridgePort !== undefined,
      bridgeToken: o.bridgeToken !== undefined,
      bridgeTokenFile: o.bridgeTokenFile !== undefined,
    }
  }

  /**
   * Directory of the local packdata (environment variable first; the default when neither is set). The caller
   * resolves relative paths against brain/.
   */
  packdataDir(): string {
    return this.overrides.packdataDir ?? (this.config.packdataDir || DEFAULT_PACKDATA_DIR)
  }

  /** The squad this bot is in; undefined when it is in none. */
  squad(): SquadConfig | undefined {
    return this.overrides.squad
  }

  /** The connection parameters the bridge actually uses (environment variables take precedence). */
  bridgeSettings(): BridgeConfig {
    const { bridge } = this.config
    const o = this.overrides
    return {
      ...bridge,
      host: o.bridgeHost ?? bridge.host,
      port: o.bridgePort ?? bridge.port,
      token: o.bridgeToken ?? bridge.token,
      tokenFile: o.bridgeTokenFile ?? bridge.tokenFile,
    }
  }

  private save(): void {
    if (!this.shared) {
      writeJsonAtomic(this.file, this.config)
      return
    }
    // The providers go to the squad's file, and only when this bot changed them; its own file holds the rest
    const { providers, ...own } = this.config
    if (JSON.stringify(providers) !== JSON.stringify(this.shared.get())) this.shared.set(providers)
    this.sharedSeen = this.shared.get()
    writeJsonAtomic(this.file, own)
  }
}

/** The mask of a key for people to read: shows only the first few and the last 4 characters. */
export function maskSecret(secret: string): string {
  if (secret.length === 0) return ''
  if (secret.length <= 8) return '…'
  const head = /^[A-Za-z]{2,4}-/.exec(secret)?.[0] ?? ''
  return `${head}…${secret.slice(-4)}`
}
