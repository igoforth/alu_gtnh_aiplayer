// The web panel: static pages (the Next.js export built from panel/, static.ts) + the HTTP API. Uses only node:http.
// Authentication: apart from logging in and querying the session, everything under /api/ needs a session; every write
// (non-GET) has its Origin checked.
// API keys can be written but never read: no endpoint returns a complete key.

import { LANGUAGES, N_, defaultLanguage, isLanguage, languageOf, panelCatalog, translator } from '../i18n/index.ts'
import type { Language, Translate } from '../i18n/index.ts'
// Activity-log notes are stored, and the model reads them back (read_log), so they are written in the bot's language
// with _(). Answers to the panel are N_() keys, translated into the request's language when they are sent.
import { _ } from '../i18n/agent.ts'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AgentState, AgentStatus, CompactNowResult } from '../agent/agent.ts'
import type { LinkState, StopResult } from '../agent/lines.ts'
import type { HelperOverview } from '../agent/helpers.ts'
import type { HelperRecord } from '../store/helpers.ts'
import type { LineName } from '../tools/index.ts'
import type { RunLogStore } from '../agent/run-log.ts'
import { historyTokens } from '../agent/compaction.ts'
import type { AgentEvent } from '../agent/events.ts'
import { defaultPersona } from '../agent/prompt.ts'
import type { BridgeApi } from '../bridge/api.ts'
import type { BridgeStatus } from '../bridge/client.ts'
import { BridgeError, SQUAD_JOB_MAX_CHARS, SQUAD_STYLE_MAX_CHARS } from '../bridge/protocol.ts'
import type { BotStatus, SquadCustomization, SquadListResult, SquadStartParams } from '../bridge/protocol.ts'
import { DRAFTS_MAX, DRAFT_MAX_SIDE, DesignStoreError, IMAGES_MAX, IMAGE_MAX_BYTES, IMAGE_MAX_SIDE, SCHEMATIC_MAX_BYTES, blockCount, kindKey, materialsOf, storeDraft, toSchematic } from '../design/index.ts'
import type { DesignWorkspace } from '../design/index.ts'
import { ChatGptAuthError, USAGE_URL, listAdapters } from '../llm/index.ts'
import type { AntigravityAccount, ChatGptAccount, ClaudeCodeAccount, ProviderConfig, RemoteModelsResult, TestConnectionResult } from '../llm/index.ts'
import { StructureBook } from '../packdata/index.ts'
import type { GuideBook, TextureAtlas, TooltipTable } from '../packdata/index.ts'
import { PlannerStoreError } from '../planner/store.ts'
import { pictureMediaType } from '../store/pictures.ts'
import type { PlannerWorkspace, PlannerReadSection } from '../planner/workspace.ts'
import { BlockLooks, GridError, gridFromBlocks, gridFromDraft, renderView, sceneOf } from '../render/index.ts'
import type { BlockKind, Scene, VoxelGrid } from '../render/index.ts'
import type { ActivityEntry, ActivityLog } from '../store/activity-log.ts'
import { JOB_MAX_CHARS, isAccountName, isValidPlayerName, maskSecret, modelDisplayName, resolveModel, sanitizeModel, sanitizeProvider, spawnParams } from '../store/config.ts'
import type { BotConfig, BotSkin, ConfigStore, ModelConfig, StoredProvider } from '../store/config.ts'
import type { ServerSettingsStore } from '../store/server-settings.ts'
import type { WorldSettingsStore } from '../store/world-settings.ts'
import type { World } from '../store/world.ts'
import { FEEDBACK_CATEGORIES } from '../store/feedback.ts'
import type { FeedbackReport, FeedbackStore } from '../store/feedback.ts'
import type { HistoryStore } from '../store/history.ts'
import { MANUAL_BODY_MAX_CHARS, MANUAL_NAME_MAX_CHARS, MANUAL_SUMMARY_MAX_CHARS, ManualError, USER_MANUALS_MAX } from '../store/manuals.ts'
import type { ManualStore } from '../store/manuals.ts'
import type { MemoryStore } from '../store/memory.ts'
import type { SquadStore } from '../store/squad.ts'
import type { Reminder, Watcher } from '../store/watchers.ts'
import type { UsageStore } from '../store/usage.ts'
import type { ItemIcons } from '../packdata/icons.ts'
import { PanelLive } from './live.ts'
import { SkinPictures, lookUpSkin, skinPictureSource, skinTexture } from './skin.ts'
import type { SkinLookup } from './skin.ts'
import { BlueprintViews, pictureRequest } from './blueprint-view.ts'
import { PanelFiles, contentSecurityPolicy } from './static.ts'
import { sendKept } from './answer.ts'
import { DoorClosed, SQUAD_KEY_HEADER, doorUrl, passOn, squadBoard } from './gateway.ts'
import {
  LoginLimiter,
  sessionCookieName,
  TUNNEL_KEY_HEADER,
  TUNNEL_OWNER_HEADER,
  TUNNEL_PLAYER_HEADER,
  checkPassword,
  createSessionValue,
  originAllowed,
  parseCookies,
  safeEqual,
  sessionCookie,
  verifySessionValue,
} from './auth.ts'
import { HttpError, accepted, available, bad, check, errorIn, found, given, messageIn, refusal } from './refusals.ts'
import type { Check, PanelVars, Refusals } from './refusals.ts'
import type { HelperStatus, MethodsEnv, TodoPanelAccess } from './data-api.ts'
import type { MethodAccess } from '../tools/methods.ts'
import { blueprintRead, guideBooks, guidePage, guideSearch, helperStop, helperView, historyCompact, itemTooltips, logPage, methodsDelete, methodsList, methodsPut, panelStatus, runList, runRecords, todoDelete, todoEdit, todoList } from './data-api.ts'
import type { HistorySize } from './data-api.ts'
import { fields, needed, oneOf, record, string, text, withDefault } from '../fields.ts'
import { hostTimeZone, timeZoneNamed } from '../time-zone.ts'
import { RecentMap, isRecord, stringsOf } from '../util.ts'

export interface PanelDeps {
  config: ConfigStore
  /**
   * The key the game server's mod signs its relayed requests with (auth.ts, tunnelKey). A request that carries it
   * needs no session: the mod has checked who the player is. Absent when the mod did not start this brain.
   */
  tunnelKey?: string
  /**
   * The owner's name and rules for the loaded world ("This world" on the Player page). When absent (tests, older
   * assemblies) they are the config's bot.environment.
   */
  worldSettings?: WorldSettingsStore
  /**
   * What the owner set for the whole server ("This server" on the Player page): the time zone of the clock the bots
   * read. When absent (tests) there is nowhere to keep it: the host's zone is in use and a change is not taken.
   */
  serverSettings?: ServerSettingsStore
  /** The world the game server has loaded, as the body reported it; undefined from a body that reports none. */
  world?(): World | undefined
  memory: MemoryStore
  usage: UsageStore
  log: ActivityLog
  /** The work line's history (simply "the conversation history" when there is only one line). */
  history: HistoryStore
  /** The talk line's history. When absent (older assemblies, tests) the panel only deals with the work line's. */
  talkHistory?: HistoryStore
  manuals: ManualStore
  /** For making its own designs: blueprint drafts and images the owner uploaded. */
  design: DesignWorkspace
  /** Read-only access to offline production analyses; these routes cannot start a calculation or body task. */
  planner?: PlannerWorkspace
  /** Feedback book: feedback it recorded itself. */
  feedback: FeedbackStore
  /**
   * Images it looked at (shown in the conversation log), and the box each was drawn from (for the 3D preview). When
   * absent the log has no images.
   */
  pictures?: { get(id: string): Buffer | undefined; blocks(id: string): unknown }
  /** Atlas of block textures (textures/ in the local packdata). When absent the 3D preview draws in block colors. */
  textures?: TextureAtlas
  /**
   * How multiblock machines are built (from the local packdata). When absent the "Multiblock
   * structures" section says this data is missing.
   */
  structures?: StructureBook
  /** The in-game guide (from the local packdata). When absent /api/guide says this data is missing. */
  guide?: GuideBook
  /** Base methods (store/methods.ts), and the local packdata used to check an entry. */
  methods?: MethodAccess
  methodsEnv?(): MethodsEnv
  /** The to-do list (store/todo.ts): the one shared by both lines and the owner. When absent /api/todo says so. */
  todo?: TodoPanelAccess
  /**
   * Item tooltips (from the local packdata). When absent /api/items/tooltips says this data is missing.
   */
  tooltips?: TooltipTable
  /**
   * Atlas of item icons (icons/ in the local packdata). false: there is none; absent: the panel looks once in the
   * configured packdata directory. Without it the inventory uses substitutes.
   */
  icons?: ItemIcons | false
  /** The squad this bot is in: the leader's panel shows all of it, a member's lets the leader's in (gateway.ts). */
  squad?: SquadStore
  /** The game server's mod started this brain: how it reaches the game is not set here. */
  managed?: boolean
  bridge: BridgeApi
  bridgeStatus(): BridgeStatus
  /** Brings it up if it is offline automatically (agent/presence.ts); does nothing otherwise. */
  comeBack?(reason: string): Promise<void>
  agent: {
    handleEvent(ev: AgentEvent): void
    /** The work line's status (the routine and the tracked tasks are there). */
    status(): AgentStatus
    /** One line's status. */
    statusOf?(line: LineName): AgentStatus
    /** What one line's model and turn look like right now (used by GET /api/status). */
    state?(line: LineName): AgentState
    /** What is pending between the two lines: the answer the work line is waiting for, and the last message it sent. */
    linkState?(): LinkState
    /**
     * Full stop: cancels all of the body's tasks, stops the routine, and interrupts the step the work line is
     * thinking through.
     */
    stopWork?(reason: string, by: 'panel'): Promise<StopResult>
    /**
     * Runs a request that cancels tasks; the matching "task canceled" received during and after it doesn't wake the
     * model.
     */
    ownCancel<T extends { ids?: string[]; replaced?: string[] }>(fn: () => Promise<T>): Promise<T>
    /** Stops the running routine; returns false when none is running. */
    stopRoutine?(): boolean
    /**
     * Roughly how large a line's context will be at its next model call (tokens): the number compared with its
     * compaction threshold. When absent it is estimated from the history's characters.
     */
    contextTokens?(line: LineName): number
    /** The compaction threshold a line runs with (less than the configured one for a model with a small window). */
    historyThreshold?(line: LineName): number
    /** Writes a line's history into a handoff note now (dryRun: writes without storing). */
    compactNow?(line: LineName, opts: { dryRun?: boolean }): Promise<CompactNowResult>
    /** Clears background/queued events alongside a panel conversation history wipe. */
    clearConversation?(line?: LineName): void
    /** Helpers the talk line sent off: those thinking and those finished recently (without the course). */
    helperOverview?(limit?: number): HelperOverview
    /** The complete record of one helper. */
    helperView?(id: string): HelperRecord | undefined
    /** Stops a helper that is thinking; returns false when it isn't. */
    stopHelper?(id: string): boolean
  }
  reminders: { list(): Reminder[]; remove(id: string): boolean }
  watchers?: { list(): Watcher[]; remove(id: string): boolean }
  /** Details of every run of the programs it writes (routines, run_program). When absent /api/runs is empty. */
  runs?: RunLogStore
  testConnection(config: ProviderConfig): Promise<TestConnectionResult>
  /** Asks an API which models it has (config.model isn't used). */
  listModels(config: ProviderConfig): Promise<RemoteModelsResult>
  /** The ChatGPT sign-in the squad shares (llm/chatgpt-account.ts). When absent /api/chatgpt says there is none. */
  chatgpt?: ChatGptAccount
  /** The Antigravity CLI's sign-in on this machine (llm/antigravity-account.ts). When absent /api/antigravity says there is none. */
  antigravity?: AntigravityAccount
  /** Claude Code's sign-in on this machine (llm/claude-code-account.ts). When absent /api/claude-code says there is none. */
  claudeCode?: ClaudeCodeAccount
  /** Looks up the skin a Minecraft account wears (Mojang); without it, skin.ts asks Mojang itself. */
  lookUpSkin?(account: string): Promise<SkinLookup>
  /** The pictures of the skins it wears, for the panel's head (GET /api/bot/skin.png); without it, kept in memory only. */
  skinPictures?: SkinPictures
  /** The panel's pages: the Next.js static export, default brain/panel/out. */
  panelDir?: string
  now?(): number
}

/**
 * What came of a new name or skin in the game (PUT /api/bot's `game`). applied: the body changed it, the same player
 * (online: it rejoined; rejoinError: it could not log back in). not_in_game: the body has no bot by that name yet.
 * old_body: the body is too old to change a player. disconnected: no game connected. In the last three only the
 * brain's setting changed. renamed and skin (the account, null for the default) say what was asked.
 */
type ProfileOutcome = {
  renamed?: { was: string; name: string }
  skin?: string | null
} & ({ state: 'applied'; online: boolean; rejoinError?: string } | { state: 'not_in_game' | 'old_body' | 'disconnected' })

const MAX_BODY_BYTES = 1024 * 1024
/** How long an answer to squad.list is shown before the game is asked again; longer when the body keeps no squad. */
const SQUAD_LIST_MS = 2000
const SQUAD_UNMANAGED_MS = 60_000
/** Upper limit for a blueprint file, set by the protocol (blueprint.put takes at most 2 MiB). */
export const BLUEPRINT_MAX_BYTES = 2 * 1024 * 1024
/**
 * The request body for uploading a blueprint: the file in base64 (4/3 as long) plus the name and the JSON around it.
 * Only this one endpoint allows bodies this large.
 */
const BLUEPRINT_BODY_MAX_BYTES = Math.ceil(BLUEPRINT_MAX_BYTES / 3) * 4 + 4096
const BLUEPRINT_NAME_MAX_CHARS = 80
const COMMAND_MAX_CHARS = 2000
const MODELS_PER_PROVIDER_MAX = 40
/**
 * The feedback book's list gives at most this many entries at a time (newest first); earlier ones are in the exported
 * file.
 */
const FEEDBACK_LIST_MAX = 300
const PASSWORD_MIN_CHARS = 8
/** The endpoints about the login itself. */
const SESSION_ROUTES: ReadonlySet<string> = new Set(['/session', '/login', '/logout', '/settings/password'])

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': contentSecurityPolicy(),
}

/** What the game server said instead of starting or stopping a member. */
const SQUAD_REFUSALS: Refusals = {
  unknown_method: [501, 'old_body', N_("The mod on the game server is from before it ran squads itself: it cannot start or stop a member's brain")],
  busy: [503, 'preparing', N_("The game server is still preparing what a member's brain runs on; try again in a few minutes ({{message}})")],
  denied: [409, 'refused', N_('The game server refused it: {{message}}')],
  not_found: [404, 'no_such_bot', N_('There is no such bot in the squad')],
  bad_request: [400, 'bad_request', N_('The game server did not accept it: {{message}}')],
  disconnected: [503, 'disconnected', N_('The game is not connected')],
}

/** An account a command-line program keeps, as the panel drives it. */
interface CliAccount {
  status(): Promise<{ signedIn: boolean }>
  startLogin(): Promise<void>
  completeLogin(code: string): Promise<void>
  cancelLogin(): void
  signOut(): Promise<boolean>
}

const CHATGPT_REFUSALS: Refusals = {
  consent_required: [409, 'consent_required', N_('Agree to the notice first')],
  no_login: [409, 'no_login', N_('No sign-in is waiting; start it again')],
  not_callback: [400, 'not_callback', N_('That is not the address this sign-in ends on. Copy the whole address from the browser\'s address bar: it starts with http://127.0.0.1')],
  state_mismatch: [400, 'state_mismatch', N_('That address belongs to another sign-in attempt. Open the link shown now and copy the address it ends on')],
}

const SKIN_REFUSALS: Refusals = {
  no_account: [404, 'no_account', N_('There is no Minecraft account named {{account}}')],
  default_skin: [409, 'default_skin', N_('The account {{account}} wears the default skin; there is no skin of its own to take')],
  unreachable: [503, 'unreachable', N_('Could not ask Mojang for the skin: {{detail}}')],
}

const BAD_NAME = N_('A name is 1–16 characters with no spaces, slashes or § (it can be Chinese on an offline-mode server)')
const BAD_SKIN = N_('A skin is given by the name of a Minecraft account: 1–16 letters, digits or _')
const BAD_JOB = N_('A job is text of at most {{max}} characters')

/** The string that was sent, or an empty one. */
const textOf = withDefault(string, '')

/** Whether it names an account whose skin to wear, or, as an empty string, the default skin. */
const isSkinChoice = (v: unknown): v is string => typeof v === 'string' && (v.trim() === '' || isAccountName(v.trim()))

/** Text of at most max characters. */
const upTo = (max: number) => (v: unknown): boolean => typeof v === 'string' && v.length <= max

/** What the leader's panel may set for a member it starts, within the body's limits. */
const MEMBER_CHECKS: readonly Check[] = [
  ['job', upTo(SQUAD_JOB_MAX_CHARS), BAD_JOB, { max: SQUAD_JOB_MAX_CHARS }],
  ['style', upTo(SQUAD_STYLE_MAX_CHARS), N_('A speaking style is text of at most {{max}} characters'), { max: SQUAD_STYLE_MAX_CHARS }],
  ['skin', isSkinChoice, BAD_SKIN],
]
const trimmed = (raw: unknown): string | undefined => string(raw)?.trim()
const readMember = fields({ job: trimmed, style: trimmed, skin: trimmed })

const BOT_CHECKS: readonly Check[] = [
  ['name', (v) => typeof v === 'string' && isValidPlayerName(v.trim()), BAD_NAME],
  // The name of the Minecraft account whose skin it wears; null or empty for the default skin
  ['skin', (v) => v === null || isSkinChoice(v), BAD_SKIN],
  ['systemPrompt', (v) => typeof v === 'string', N_('The persona prompt must be text')],
  ['job', (v) => typeof v === 'string' && v.trim().length <= JOB_MAX_CHARS, BAD_JOB, { max: JOB_MAX_CHARS }],
  ['language', isLanguage, N_('language must be one of: {{languages}}'), { languages: LANGUAGES }],
]

const readManual = record({ name: needed(string), summary: needed(string), body: needed(string) })
const readNote = record({ key: needed(string), text: needed(string) })
const readFeedbackStatus = record({ id: needed(string), status: needed(oneOf('new', 'seen', 'handled')) })

/** The content of an uploaded file, as the base64 it came in. */
function base64Of(raw: unknown, missing: string, malformed: string): string {
  const data = textOf(raw)
  if (data.length === 0) throw bad(missing)
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw bad(malformed)
  return data
}

/** The answer while the login limiter holds a client back: how many seconds it waits. */
function tooManyAttempts(waitMs: number): HttpError {
  const seconds = Math.ceil(waitMs / 1000)
  return seconds === 1
    ? new HttpError(429, 'too_many_attempts', N_('Too many wrong passwords: try again in 1 second'))
    : new HttpError(429, 'too_many_attempts', N_('Too many wrong passwords: try again in {{seconds}} seconds'), { seconds })
}

const SENSITIVE_HEADER_RE = /key|token|secret|auth|cookie|password/i

/**
 * The provider config the panel may see: no apiKey, only a mask and a "set" flag; sensitive custom headers are masked
 * too. The models under it are given as they are.
 */
export function maskProvider(p: StoredProvider): Record<string, unknown> {
  const { apiKey, extraHeaders, ...rest } = p
  const out: Record<string, unknown> = { ...rest, apiKeySet: apiKey.length > 0, apiKeyMasked: maskSecret(apiKey) }
  if (extraHeaders) {
    out.extraHeaders = Object.fromEntries(
      Object.entries(extraHeaders).map(([name, value]) => [name, SENSITIVE_HEADER_RE.test(name) ? maskSecret(value) : value]),
    )
  }
  return out
}

function sameHost(a: string, b: string): boolean {
  try {
    return new URL(a).host.toLowerCase() === new URL(b).host.toLowerCase()
  } catch {
    return false
  }
}

/**
 * Merges what the panel submitted with the saved config into a complete provider config.
 * - an empty apiKey = no change;
 * - a masked header handed back as it was = no change;
 * - the base URL points to a different host and the key wasn't entered again: refused. Otherwise anyone who gets onto
 *   the panel could point the address at their own machine and obtain the key;
 * - without models: for an existing provider the models under it stay as they are (models have their own endpoints
 *   for adding, changing and deleting); a new one can bring its first model along with model.
 */
export function mergeProvider(input: unknown, existing: StoredProvider | undefined, id: string): StoredProvider {
  if (!isRecord(input)) throw bad(N_('The request is not valid'))
  const raw: Record<string, unknown> = { ...input, id }
  if (existing && !Array.isArray(raw.models)) {
    raw.models = existing.models
    delete raw.model
  }
  const newKey = textOf(raw.apiKey).trim()
  const keepsSecret = newKey.length === 0 && existing !== undefined && existing.apiKey.length > 0
  raw.apiKey = newKey.length > 0 ? newKey : (existing?.apiKey ?? '')

  let keepsHeaderSecret = false
  if (isRecord(raw.extraHeaders) && existing?.extraHeaders) {
    const headers: Record<string, unknown> = { ...raw.extraHeaders }
    for (const [name, value] of Object.entries(headers)) {
      const old = existing.extraHeaders[name]
      if (old !== undefined && SENSITIVE_HEADER_RE.test(name) && value === maskSecret(old)) {
        headers[name] = old
        keepsHeaderSecret = true
      }
    }
    raw.extraHeaders = headers
  }

  const clean = accepted(Error, 'bad_request', () => sanitizeProvider(raw))
  if (existing && (keepsSecret || keepsHeaderSecret) && !sameHost(existing.baseUrl, clean.baseUrl)) {
    throw new HttpError(400, 'key_required', N_('The service URL moved to another host: enter the API key again (and the masked request headers)'))
  }
  return clean
}

/**
 * Drawn pictures of drafts are kept: looking at the same draft from another angle needn't draw it again each time.
 * This many are stored.
 */
const DRAFT_PICTURES_CACHED = 48

/** What a handler is given: the JSON body of a write ({} otherwise), the query, and the request's language for what an answer says besides its errors. */
interface Call {
  body: Record<string, unknown>
  q: URLSearchParams
  t: Translate
  req: http.IncomingMessage
  res: http.ServerResponse
  /** The parts of the address that name a provider and one of its models. */
  id: string
  model: string
}

/** Gives what is sent as JSON; one that answered through `res` itself gives nothing. */
type Handler = (call: Call) => unknown

/** Where the config keeps which model a line (or the helpers) uses. */
const SELECTION = {
  talk: ['talkProviderId', 'talkModelId'],
  work: ['activeProviderId', 'activeModelId'],
  helper: ['helperProviderId', 'helperModelId'],
} as const

/** The version in the address changes with the content: the browser may keep it for good. */
const FOR_GOOD = { 'Cache-Control': 'private, max-age=604800, immutable' }

export class PanelServer {
  private readonly deps: PanelDeps
  private readonly panelFiles: PanelFiles
  private readonly limiter = new LoginLimiter()
  private readonly server: http.Server
  private readonly streams = new Set<http.ServerResponse>()
  /** Drawn draft pictures: the key is "draft name, time saved, how it is viewed, size". */
  private readonly draftPictures = new RecentMap<string, Buffer>(DRAFT_PICTURES_CACHED)
  private looks: { table: object; looks: BlockLooks } | undefined
  private unsubscribeLog: (() => void) | undefined
  private heartbeat: NodeJS.Timeout | undefined
  private overviewCache: { at: number; data: unknown } | undefined
  /**
   * Data for the "Now" page: what it carries, the open screen, people nearby, the top view of the ground around it
   * (live.ts).
   */
  private readonly live: PanelLive
  /**
   * The largest entry id pushed on the live log so far (one with a smaller id pushed again is a new version of the
   * same entry).
   */
  private lastBroadcastId = 0
  /**
   * What blueprints on the server look like ("View" on the "Blueprints" page): blocks read and pictures drawn are
   * kept for a while (blueprint-view.ts).
   */
  private readonly blueprintViews: BlueprintViews
  private readonly skinPictures: SkinPictures
  /** What the leader's panel shows to be let in here; only a member of a squad has one. */
  private squadKey: string | undefined
  /** The last answer to squad.list, and until when it is shown. */
  private squadListed: { list: SquadListResult | undefined; until: number } | undefined
  private readonly routes: Readonly<Record<string, Handler>>

  constructor(deps: PanelDeps) {
    this.deps = deps
    this.routes = this.routeTable()
    this.live = new PanelLive({ ...deps, now: () => this.now() })
    this.blueprintViews = new BlueprintViews({
      bridge: deps.bridge,
      looks: () => this.blockLooks(),
      localName: (kind) => this.deps.design.nameOf(kind),
      scene: (grid, nameOf) => this.model(grid, nameOf),
      now: () => this.now(),
    })
    this.panelFiles = new PanelFiles(deps.panelDir)
    this.skinPictures = deps.skinPictures ?? new SkinPictures()
    this.server = http.createServer((req, res) => {
      void this.handle(req, res)
    })
  }

  listen(host: string, port: number): Promise<{ host: string; port: number }> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(port, host, () => {
        this.server.off('error', reject)
        const addr = this.server.address()
        this.unsubscribeLog = this.deps.log.subscribe((entry) => this.broadcast(entry))
        this.heartbeat = setInterval(() => {
          for (const res of this.streams) res.write(': ping\n\n')
        }, 25_000)
        this.heartbeat.unref()
        const bound = typeof addr === 'object' && addr ? addr.port : port
        if (this.deps.squad?.role === 'member') {
          this.squadKey = crypto.randomBytes(32).toString('base64url')
          this.deps.squad.openDoor(doorUrl(host, bound), this.squadKey)
        }
        resolve({ host, port: bound })
      })
    })
  }

  close(): Promise<void> {
    this.unsubscribeLog?.()
    if (this.heartbeat) clearInterval(this.heartbeat)
    for (const res of this.streams) res.end()
    this.streams.clear()
    return new Promise((resolve) => {
      this.server.close(() => resolve())
      this.server.closeAllConnections()
    })
  }

  // ── Entry point for requests ──

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v)
    try {
      const url = new URL(req.url ?? '/', 'http://panel.local')
      this.checkTunnelOwner(req)
      if (url.pathname.startsWith('/api/')) {
        res.setHeader('Cache-Control', 'no-store')
        await this.handleApi(req, res, url)
      } else if (url.pathname.startsWith('/bots/')) {
        res.setHeader('Cache-Control', 'no-store')
        await this.handleMember(req, res, url)
      } else {
        this.serveStatic(req, res, url.pathname)
      }
    } catch (e) {
      if (res.headersSent) {
        res.end()
        return
      }
      // Answers are in the request's language: t() translates a key marked with N_ where it was written.
      const t = this.textFor(req)
      if (e instanceof HttpError) {
        this.json(res, e.status, { error: { code: e.code, message: messageIn(t, e) } })
      } else if (e instanceof PlannerStoreError) {
        const status = e.code === 'not_found' ? 404 : e.code === 'unavailable' ? 503 : e.code === 'too_large' ? 413 : e.code.startsWith('invalid_') ? 400 : 409
        this.json(res, status, { error: { code: e.code, message: errorIn(t, e) } })
      } else if (e instanceof BridgeError) {
        const status = e.code === 'disconnected' || e.code === 'timeout' ? 503 : 502
        this.json(res, status, { error: { code: e.code, message: t(N_('The game side did not do it: {{message}} ({{code}})'), { message: e.message, code: e.code }) } })
      } else {
        console.error('[panel] request failed:', e)
        this.json(res, 500, { error: { code: 'internal', message: t(N_('The panel hit an internal error; the details are in the brain process output')) } })
      }
    }
  }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    this.send(res, 'application/json; charset=utf-8', JSON.stringify(body), {}, status)
  }

  private send(res: http.ServerResponse, type: string, body: string | Buffer, headers: http.OutgoingHttpHeaders = {}, status = 200): void {
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), ...headers })
    res.end(body)
  }

  /** A line in the activity log about what was done on the panel. */
  private note(text: string): void {
    this.deps.log.add({ kind: 'info', text })
  }

  /** The language a request asks for: the panel's own header, then the browser's, then the default. */
  private languageOf(req: http.IncomingMessage): Language {
    const header = req.headers['x-panel-lang']
    const own = Array.isArray(header) ? header[0] : header
    return isLanguage(own) ? own : languageOf(req.headers['accept-language'], defaultLanguage())
  }

  private textFor(req: http.IncomingMessage): Translate {
    return translator('server', this.languageOf(req))
  }

  private serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): void {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed', N_('Method not supported'))
    // The catalog of the panel's language, read from locales/: the pages fetch it before they first render
    const catalog = /^\/locales\/panel\.(\w+)\.json$/.exec(pathname)
    if (catalog) {
      if (!isLanguage(catalog[1])) throw new HttpError(404, 'not_found', N_('No such page'))
      sendKept(req, res, { type: 'application/json; charset=utf-8', body: Buffer.from(JSON.stringify(panelCatalog(catalog[1]))), cache: 'no-cache' })
      return
    }
    // A file of the panel's static export; a page comes with the CSP that lets exactly its own inline scripts run
    if (!this.panelFiles.built()) throw new HttpError(503, 'panel_not_built', N_('The panel has not been built: run pnpm build:panel in brain/'))
    const file = found(this.panelFiles.resolve(pathname), N_('No such page'))
    sendKept(req, res, {
      type: file.type,
      body: fs.readFileSync(file.file),
      cache: file.immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      ...(file.policy ? { headers: { 'Content-Security-Policy': file.policy } } : {}),
    })
  }

  /** The request was relayed by the game server's mod for a player it let in. */
  private fromTunnel(req: http.IncomingMessage): boolean {
    const key = req.headers[TUNNEL_KEY_HEADER]
    return this.deps.tunnelKey !== undefined && typeof key === 'string' && safeEqual(key, this.deps.tunnelKey)
  }

  /** A relayed request the mod marked "owners only" is refused unless its player is on the owner list. */
  private checkTunnelOwner(req: http.IncomingMessage): void {
    if (!this.fromTunnel(req) || req.headers[TUNNEL_OWNER_HEADER] !== '1') return
    // Stricter than who may give orders: an empty owner list names nobody
    const player = req.headers[TUNNEL_PLAYER_HEADER]
    const name = typeof player === 'string' ? player.toLowerCase() : undefined
    if (name === undefined || !this.deps.config.get().bot.owners.some((o) => o.toLowerCase() === name)) {
      throw new HttpError(403, 'not_owner', N_("Only this AI player's owners may open its panel from the game"))
    }
  }

  private hasSession(req: http.IncomingMessage): boolean {
    if (this.fromTunnel(req)) return true
    const panel = this.deps.config.get().panel
    return verifySessionValue(parseCookies(req.headers.cookie)[sessionCookieName(req)], panel.sessionSecret, panel.password, this.now())
  }

  private async readBody(req: http.IncomingMessage, maxBytes = MAX_BODY_BYTES, tooLarge = N_('The request body is too large'), tooLargeVars?: PanelVars): Promise<Record<string, unknown>> {
    const type = String(req.headers['content-type'] ?? '')
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      const buf = chunk as Buffer
      size += buf.length
      if (size > maxBytes) throw new HttpError(413, 'too_large', tooLarge, tooLargeVars)
      chunks.push(buf)
    }
    if (size === 0) return {}
    if (!type.toLowerCase().startsWith('application/json')) throw new HttpError(415, 'bad_request', N_('The request body must be JSON'))
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (isRecord(parsed)) return parsed
    } catch {
      /* Answered below, like JSON that is not an object */
    }
    throw bad(N_('The request body is not a valid JSON object'))
  }

  /** /bots/<id>/api/…: about a member of the squad this bot leads. Logged in here is enough; the member's panel answers. */
  private async handleMember(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const [, id, route] = /^\/bots\/([A-Za-z0-9_-]{1,80})\/api(\/.*)$/.exec(url.pathname) ?? []
    const squad = this.deps.squad
    if (id === undefined || route === undefined || squad?.role !== 'leader') throw new HttpError(404, 'not_found', N_('No such endpoint'))
    if (req.method !== 'GET' && req.method !== 'HEAD' && !originAllowed(req)) {
      throw new HttpError(403, 'bad_origin', N_('Writes must come from the panel page itself (the Origin does not match)'))
    }
    if (!this.hasSession(req)) throw new HttpError(401, 'unauthorized', N_('Log in first'))
    // The login is this panel's, for the whole squad: a member's own is not reached from here
    if (SESSION_ROUTES.has(route)) throw new HttpError(404, 'not_found', N_('No such endpoint'))
    const member = squad.memberDoor(id, this.now())
    if (!member) throw new HttpError(404, 'no_such_bot', N_('There is no such bot in the squad'))
    if (!member.door) throw new HttpError(503, 'bot_down', N_("{{name}}'s brain is not running"), { name: member.name })
    try {
      await passOn(req, res, member.door, `/api${route}${url.search}`)
    } catch (e) {
      if (!(e instanceof DoorClosed)) throw e
      if (!res.headersSent && !res.destroyed) throw new HttpError(503, 'bot_down', N_("{{name}}'s brain does not answer; it may be restarting"), { name: member.name })
    }
  }

  // ── A managed squad: the members the game server keeps and runs (squad.list, squad.start, squad.stop) ──

  /**
   * What the game server keeps, asked at most every few seconds however many browsers look; undefined when this
   * brain is not connected, or the body does not manage squads (it is from before that, or this brain is not the
   * one it started as the leader).
   */
  private async squadList(): Promise<SquadListResult | undefined> {
    const now = this.now()
    if (this.squadListed && now < this.squadListed.until) return this.squadListed.list
    let list: SquadListResult | undefined
    let keepMs = SQUAD_LIST_MS
    try {
      list = await this.deps.bridge.squadList()
    } catch (e) {
      // An older body stays older until it is replaced, which reconnects: asked again only now and then
      if (e instanceof BridgeError && (e.code === 'unknown_method' || e.code === 'denied')) keepMs = SQUAD_UNMANAGED_MS
    }
    this.squadListed = { list, until: now + keepMs }
    return list
  }

  private leaderOnly(): void {
    if (this.deps.squad?.role !== 'leader') throw new HttpError(404, 'not_found', N_('No such endpoint'))
  }


  /** Asks the game server for a change to the squad. What it says instead of doing it is an answer for the panel. */
  private async squadAsk<T>(ask: () => Promise<T>): Promise<T> {
    try {
      const done = await ask()
      this.squadListed = undefined
      return done
    } catch (e) {
      throw (e instanceof BridgeError && refusal(SQUAD_REFUSALS, e.code, { message: e.message })) || e
    }
  }

  /** job, style and skin of a request, within the body's limits. */
  private squadCustomization(body: Record<string, unknown>): SquadCustomization {
    check(body, MEMBER_CHECKS)
    return readMember(body)
  }

  /** Starts a member's brain: { id, job?, style?, skin? } for a stored one, { create: { name, job?, style?, skin? } } for a new one. */
  private async squadStart(body: Record<string, unknown>): Promise<unknown> {
    this.leaderOnly()
    let params: SquadStartParams
    if (isRecord(body.create)) {
      const name = textOf(body.create.name).trim()
      if (!isValidPlayerName(name)) throw bad(BAD_NAME)
      const custom = this.squadCustomization(body.create)
      // An empty field of the form is one not filled in
      params = { create: { name, ...Object.fromEntries(Object.entries(custom).filter(([, value]) => value !== '')) } }
    } else {
      if (!textOf(body.id)) throw bad(N_('Say which bot: id, or create with a name'))
      const set = this.squadCustomization(body)
      params = { id: textOf(body.id), ...(Object.keys(set).length > 0 ? { set } : {}) }
    }
    const started = await this.squadAsk(() => this.deps.bridge.squadStart(params))
    this.note('create' in params ? _('{{name}} was created as a new member of the squad and started from the panel.', { name: started.name }) : _("{{name}}'s brain was started from the panel.", { name: started.name }))
    return started
  }

  /** Sends a member out: its body leaves the game and its brain ends. */
  private async squadStop(body: Record<string, unknown>): Promise<unknown> {
    this.leaderOnly()
    const id = textOf(body.id)
    if (!id) throw bad(N_('Say which bot: id'))
    const name = this.squadListed?.list?.identities.find((m) => m.id === id)?.name ?? id
    const stopped = await this.squadAsk(() => this.deps.bridge.squadStop(id))
    this.note(_('{{name}} was sent out from the panel: its body leaves the game and its brain ends.', { name }))
    return stopped
  }

  /** The request comes from the panel of this bot's leader, which has checked the login and the Origin itself. */
  private fromLeader(req: http.IncomingMessage): boolean {
    const key = req.headers[SQUAD_KEY_HEADER]
    return this.squadKey !== undefined && typeof key === 'string' && safeEqual(key, this.squadKey)
  }

  private productionPlanner(): PlannerWorkspace {
    return available(this.deps.planner, N_('This brain has no production planner'))
  }

  private async handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? 'GET'
    const route = url.pathname.slice('/api'.length)
    const isWrite = method !== 'GET' && method !== 'HEAD'
    const fromLeader = this.fromLeader(req)
    if (isWrite && !fromLeader && !originAllowed(req)) {
      throw new HttpError(403, 'bad_origin', N_('Writes must come from the panel page itself (the Origin does not match)'))
    }

    // The two endpoints that need no session. The server's name is given even without logging in, so the login page
    // already tells which server's panel this is (the rules aren't given)
    if (route === '/session' && method === 'GET') {
      const server = this.environment().name
      this.json(res, 200, { authenticated: this.hasSession(req), ...(server ? { server } : {}) })
      return
    }
    if (route === '/login' && method === 'POST') {
      await this.login(req, res)
      return
    }

    if (!fromLeader && !this.hasSession(req)) throw new HttpError(401, 'unauthorized', N_('Log in first'))

    if (route === '/logout' && method === 'POST') {
      res.setHeader('Set-Cookie', sessionCookie('', { secure: this.isSecure(req), clear: true, name: sessionCookieName(req) }))
      this.json(res, 200, { ok: true })
      return
    }

    // By this point both the session and the Origin have been checked, and only now is the request body read; the
    // body for uploading a blueprint is larger than for other endpoints
    const uploadsBlueprint = route === '/blueprints' && method === 'POST'
    const body = !isWrite
      ? {}
      : uploadsBlueprint
        ? await this.readBody(req, BLUEPRINT_BODY_MAX_BYTES, N_('The file is too large: a schematic is at most {{max}} MiB'), { max: BLUEPRINT_MAX_BYTES / 1024 / 1024 })
        : await this.readBody(req)
    // The addresses that name a provider, and one of its models. No address holds a brace, so none is taken for a pattern
    const [, id = '', part, model = ''] = /^\/providers\/([A-Za-z0-9_-]{1,40})(?:\/(activate|models)(?:\/([A-Za-z0-9_-]{1,40}))?)?$/.exec(route) ?? []
    const pattern = `/providers/{id}${part ? `/${part}` : ''}${model ? '/{model}' : ''}`
    const handler = found(this.routes[`${method} ${route}`] ?? (id ? this.routes[`${method} ${pattern}`] : undefined), N_('No such endpoint'))
    try {
      const result = await handler({ body, q: url.searchParams, t: this.textFor(req), req, res, id, model })
      if (!res.headersSent) this.json(res, 200, result)
    } finally {
      // Whatever a write changed shows in the overview at once
      if (isWrite) this.overviewCache = undefined
    }
  }

  private isSecure(req: http.IncomingMessage): boolean {
    return req.headers['x-forwarded-proto'] === 'https'
  }

  /** Gives this browser a session that is valid with the current password. */
  private startSession(req: http.IncomingMessage, res: http.ServerResponse, now: number): void {
    const { sessionSecret, password } = this.deps.config.get().panel
    res.setHeader('Set-Cookie', sessionCookie(createSessionValue(sessionSecret, password, now), { secure: this.isSecure(req), name: sessionCookieName(req) }))
  }

  private async login(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const key = req.socket.remoteAddress ?? 'unknown'
    const now = this.now()
    const wait = this.limiter.retryAfter(key, now)
    if (wait > 0) {
      res.setHeader('Retry-After', String(Math.ceil(wait / 1000)))
      throw tooManyAttempts(wait)
    }
    const body = await this.readBody(req)
    const panel = this.deps.config.get().panel
    if (!checkPassword(body.password, panel.password)) {
      this.limiter.fail(key, now)
      throw new HttpError(401, 'wrong_password', N_('Wrong password'))
    }
    this.limiter.succeed(key)
    this.startSession(req, res, now)
    this.json(res, 200, { ok: true })
  }

  // ── Live log (SSE) ──

  private openStream({ req, res, q }: Call): void {
    const after = Number(req.headers['last-event-id'] ?? q.get('after') ?? 0) || 0
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.write('retry: 3000\n\n')
    for (const entry of this.deps.log.recent(after, 300)) res.write(this.frame(entry))
    this.streams.add(res)
    req.on('close', () => this.streams.delete(res))
  }

  private frame(entry: ActivityEntry): string {
    return `id: ${entry.id}\ndata: ${JSON.stringify(entry)}\n\n`
  }

  private broadcast(entry: ActivityEntry): void {
    // When an entry changed in place (model_call, run) is pushed again, the SSE id line is left out: the
    // Last-Event-ID the browser uses to reconnect stays that of the newest entry, so an update to an old id doesn't
    // cause everything after it to be sent again. The entry's own id is in data.
    const update = entry.id <= this.lastBroadcastId
    if (!update) this.lastBroadcastId = entry.id
    const frame = update ? `data: ${JSON.stringify(entry)}\n\n` : this.frame(entry)
    for (const res of this.streams) res.write(frame)
  }

  // ── Routes ──

  private routeTable(): Record<string, Handler> {
    const { deps } = this
    const env = (): MethodsEnv => deps.methodsEnv?.() ?? {}
    return {
      'GET /events': (call) => this.openStream(call),
      'GET /overview': () => this.overview(),
      // Everyone in the squad this bot leads; null for a bot in no squad, and for a member (its leader's panel has them)
      'GET /squad': async () => ({ squad: deps.squad?.role === 'leader' ? squadBoard(deps.squad, this.now(), await this.squadList()) : null }),
      'POST /squad/start': ({ body }) => this.squadStart(body),
      'POST /squad/stop': ({ body }) => this.squadStop(body),
      'GET /live': ({ t }) => this.live.live(t),
      'GET /minimap': ({ q, t }) => this.live.minimap(q.get('radius'), t),
      'GET /items/names': ({ q }) => this.live.itemNames(q.get('q') ?? ''),
      'GET /items/tooltips': ({ q }) => itemTooltips(deps.tooltips, q),
      'GET /icons/sheet': (call) => this.iconSheet(call),
      'GET /textures/atlas.png': ({ res }) => this.textureAtlas(res),
      // The data the panel needs (shapes in "The panel's data API" in docs/BRAIN_SPEC.md), implemented in data-api.ts
      'GET /log': ({ q }) => logPage(deps.log, q),
      'GET /status': ({ t }) => this.status(t),
      // Helpers the talk line sent off: the list (without the course), the whole course of one, stopping one
      'GET /helpers': ({ q }) => found(this.helperStatus(Math.min(60, Math.max(1, Number(q.get('limit') ?? 20) || 20))), N_('This brain has no helpers')),
      'GET /helpers/view': ({ q }) => helperView(deps.agent, q),
      'POST /helpers/stop': ({ body }) => {
        const res = helperStop(deps.agent, body)
        if (res.stopped) this.note(_('Helper {{id}} was stopped on the panel; what it has thought so far goes back to the talk line.', { id: String(body.id).trim() }))
        return res
      },
      'GET /runs': ({ q }) => runList(deps.runs, q),
      'GET /runs/records': ({ q }) => runRecords(deps.runs, q),
      'GET /blueprints/read': ({ q }) => blueprintRead(deps, q),
      'GET /blueprints/view': ({ q }) => this.blueprintViews.view(q),
      'GET /blueprints/model': ({ q }) => this.blueprintViews.model(q),
      // The URL carries a version (it changes when the content does), so this can safely be cached for a while;
      // thumbnails in the list don't carry one and are kept for less
      'GET /blueprints/picture': async ({ q, res }) => this.send(res, 'image/png', await this.blueprintViews.picture(q), { 'Cache-Control': `private, max-age=${q.has('v') ? 600 : 60}` }),
      'GET /guide': ({ q }) => guideBooks(deps.guide, q),
      'GET /guide/search': ({ q }) => guideSearch(deps.guide, q),
      'GET /guide/page': ({ q }) => guidePage(deps.guide, q),
      'GET /production': ({ q }) => this.productionPlanner().list({ offset: Number(q.get('offset') ?? 0), limit: Number(q.get('limit') ?? 25) }),
      'GET /production/record': ({ q }) =>
        this.productionPlanner().read(q.get('id') ?? '', { section: (q.get('section') ?? 'summary') as PlannerReadSection, offset: Number(q.get('offset') ?? 0), limit: Number(q.get('limit') ?? 25) }),
      'GET /production/export': (call) => this.productionExport(call),
      'GET /methods': () => methodsList(deps.methods, env()),
      'PUT /methods': ({ body }) => methodsPut(deps.methods, body, env(), this.now()),
      'DELETE /methods': ({ body }) => methodsDelete(deps.methods, body),
      'GET /todo': () => todoList(deps.todo, this.now()),
      'POST /todo': ({ body }) => todoEdit(deps.todo, body, this.now()),
      'DELETE /todo': ({ body }) => todoDelete(deps.todo, body, this.now()),
      'POST /command': ({ body }) => this.command(body),
      'GET /providers': ({ t }) => this.providers(t),
      'POST /providers': ({ body, t }) => this.createProvider(body, t),
      'POST /providers/test': ({ body }) => this.testProvider(body),
      // Asks the API which models it has, to choose from when filling in the model name. Failing to get them (the API
      // doesn't have this feature, the key is wrong, the network is down) isn't an error: the result says why, and the
      // name can still be typed by hand.
      'POST /providers/remote-models': ({ body }) => deps.listModels(resolveModel(this.providerFor(body), { id: 'draft', name: '', label: '' })),
      'PUT /providers/{id}': ({ id, body, t }) => this.updateProvider(id, body, t),
      'DELETE /providers/{id}': ({ id, t }) => this.deleteProvider(id, t),
      // Switches to this provider (using the first model under it); /models/use is for choosing a specific model
      'POST /providers/{id}/activate': ({ id, t }) => this.switchTo(t, ['talk', 'work'], this.findProvider(id), this.findProvider(id).models[0]),
      'POST /providers/{id}/models': ({ id, body, t }) => this.addModel(id, body, t),
      'PUT /providers/{id}/models/{model}': ({ id, model, body, t }) => this.updateModel(id, model, body, t),
      'DELETE /providers/{id}/models/{model}': ({ id, model, t }) => this.deleteModel(id, model, t),
      'POST /models/use': ({ body, t }) => this.useModel(body, t),
      // The ChatGPT plan's sign-in: its state (never a token), the notice agreed to, and the sign-in's steps
      'GET /chatgpt': () => this.chatgptStatus(),
      'POST /chatgpt/consent': ({ body }) => this.chatgptConsent(body),
      'POST /chatgpt/welcomed': () => this.chatgptDo((account) => account.welcomed()),
      'POST /chatgpt/login': ({ body }) => this.chatgptDo((account) => account.startLogin({ fresh: body.fresh === true })),
      'POST /chatgpt/login/complete': ({ body }) => this.chatgptDo((account) => account.completeLogin(textOf(body.url))),
      'POST /chatgpt/login/cancel': () => this.chatgptDo((account) => account.cancelLogin()),
      'POST /chatgpt/logout': () => this.chatgptLogout(),
      ...this.cliAccountRoutes('/antigravity', () => found(this.deps.antigravity, N_('This brain has no Antigravity sign-in')), () => _('Signed out of Antigravity on the panel; models of the Antigravity kind cannot be called until someone signs in again.')),
      ...this.cliAccountRoutes('/claude-code', () => found(this.deps.claudeCode, N_('This brain has no Claude Code sign-in')), () => _('Signed out of Claude Code on the panel; models of the Claude Code kind cannot be called until someone signs in again.')),
      'GET /bot': () => this.botInfo(),
      'PUT /bot': ({ body }) => this.updateBot(body),
      'GET /bot/skin.png': (call) => this.skinPicture(call),
      'POST /bot/spawn': () => this.spawn(),
      'POST /bot/despawn': () => this.despawn(),
      'POST /bot/configure': ({ body }) => this.configureBot(body),
      'POST /tasks/cancel': ({ body }) => this.cancelTask(body),
      // Routine: a program it wrote calls tools step by step in the background. Stopping it also cancels the task
      // it is doing, and the model is woken to look at the result
      'POST /routine/stop': () => {
        const stopped = deps.agent.stopRoutine?.() ?? false
        if (stopped) this.note(_('The running routine was stopped on the panel.'))
        return { stopped }
      },
      'POST /work/stop': ({ body }) => this.stopWork(body),
      'GET /memory': () => this.memoryList(),
      'PUT /memory': ({ body }) => this.memorySet(body),
      'DELETE /memory': ({ body }) => this.memoryDelete(body),
      'GET /manuals': () => this.manualList(),
      'PUT /manuals': ({ body }) => this.manualSave(body),
      'DELETE /manuals': ({ body }) => this.manualDelete(body),
      'GET /blueprints': () => this.blueprints(),
      'POST /blueprints': ({ body }) => this.uploadBlueprint(body),
      'DELETE /blueprints': ({ body }) => this.deleteBlueprint(body),
      'GET /drafts': () => this.draftList(),
      'GET /drafts/view': ({ q }) => this.draftView(q.get('name')),
      'GET /drafts/picture': (call) => this.draftPicture(call),
      'GET /drafts/model': ({ q }) => {
        const { draft } = this.findDraft(q.get('name'))
        return { name: draft.name, ...this.model(gridFromDraft(draft)) }
      },
      'DELETE /drafts': ({ body }) => this.draftDelete(body),
      'POST /drafts/publish': ({ body }) => this.draftPublish(body),
      'GET /pictures/file': (call) => this.pictureFile(call),
      'GET /pictures/model': ({ q }) => this.pictureModel(q.get('id') ?? ''),
      'GET /structures': ({ q }) => this.structureList(q.get('q') ?? ''),
      'GET /structures/model': ({ q }) => this.structureModel(q.get('id') ?? '', Number(q.get('meta') ?? 0), q.get('tier')),
      'GET /feedback': ({ q }) => this.feedbackList(q),
      'GET /feedback/view': ({ q }) => this.feedbackEntry(deps.feedback.get(q.get('id') ?? '')),
      'POST /feedback/status': ({ body }) => this.feedbackStatus(body),
      'GET /feedback/export': (call) => this.feedbackExport(call),
      'GET /images': () => this.imageList(),
      'POST /images': ({ body }) => this.imageUpload(body),
      'DELETE /images': ({ body }) => this.imageDelete(body),
      // The image itself (for <img> on the page). ImageStore checks the name, which can't leave the image directory
      'GET /images/file': ({ q, res }) => this.send(res, 'image/png', found(deps.design.images.png(q.get('name') ?? ''), N_('No such image'))),
      'POST /history/clear': ({ body }) => this.historyClear(body.line),
      'POST /history/compact': ({ body }) => historyCompact(deps.agent, body),
      'DELETE /reminders': ({ body }) => ({ removed: typeof body.id === 'string' && deps.reminders.remove(body.id) }),
      'GET /watchers': () => ({ watchers: deps.watchers?.list() ?? [] }),
      'DELETE /watchers': ({ body }) => ({ removed: typeof body.id === 'string' && (deps.watchers?.remove(body.id) ?? false) }),
      'GET /settings': () => this.settings(),
      'PUT /settings/bridge': ({ body }) => this.updateBridge(body),
      'PUT /settings/password': (call) => this.changePassword(call),
    }
  }

  private status(t: Translate): Promise<unknown> {
    const { deps } = this
    return panelStatus(
      {
        agent: deps.agent,
        bridge: deps.bridge,
        connected: () => deps.bridgeStatus().state === 'connected',
        botName: () => deps.config.get().bot.name,
        model: (line) => this.modelInUse(deps.config.lineSelection(line)),
        history: (line) => this.historySize(line),
        awayIdle: () => deps.config.get().bot.awayIdle,
        environment: () => this.environment(),
        world: () => deps.world?.(),
        ...(deps.agent.helperOverview ? { helpers: () => this.helperStatus(8)! } : {}),
      },
      this.now(),
      t,
    )
  }

  /** Each line has its own history: line says which one, and without it both are cleared. */
  private historyClear(line: unknown): unknown {
    if (line !== undefined && line !== 'talk' && line !== 'work') throw bad(N_('line can only be talk or work'))
    if (line !== 'talk') this.deps.history.clear()
    if (line !== 'work') this.deps.talkHistory?.clear()
    this.deps.agent.clearConversation?.(line)
    this.note(
      line === 'talk'
        ? _("The talk line's conversation history was cleared on the panel (memory is not affected).")
        : line === 'work'
          ? _("The work line's conversation history was cleared on the panel (memory is not affected).")
          : _("Both lines' conversation histories were cleared on the panel (memory is not affected)."),
    )
    return { ok: true }
  }

  private async productionExport({ q, res }: Call): Promise<void> {
    const { record, json, filename } = await this.productionPlanner().export(q.get('id') ?? '')
    const projectOnly = q.get('format') === 'project'
    const name = projectOnly ? `${record.id}-project.json` : filename
    this.send(res, 'application/json; charset=utf-8', projectOnly ? JSON.stringify(record.project, null, 2) : json, { 'Content-Disposition': `attachment; filename="${name}"` })
  }

  // ── Overview ──

  private async overview(): Promise<unknown> {
    const now = this.now()
    if (this.overviewCache && now - this.overviewCache.at < 1000) return this.overviewCache.data
    const cfg = this.deps.config.get()
    const bridge = this.deps.bridgeStatus()
    const name = cfg.bot.name

    let status: unknown = null
    let statusError: string | undefined
    let tasks: unknown = null
    let server: unknown = null
    if (bridge.state === 'connected') {
      const [st, tl, si] = await Promise.allSettled([
        this.deps.bridge.botStatus(name),
        this.deps.bridge.taskList(name),
        this.deps.bridge.serverInfo(),
      ])
      if (st.status === 'fulfilled') status = st.value
      else statusError = st.reason instanceof BridgeError ? `${st.reason.code}: ${st.reason.message}` : String(st.reason)
      if (tl.status === 'fulfilled') tasks = tl.value
      if (si.status === 'fulfilled') {
        const { tps, dayTime, isDay, raining, players } = si.value
        server = { tps, dayTime, isDay, raining, players: (players ?? []).map((p) => ({ name: p.name, isBot: p.isBot === true })) }
      }
    }

    const { turns, hasSummary, estimatedTokens } = this.historySize('work')!
    const lineModel = (line: LineName) => {
      const picked = this.deps.config.lineSelection(line)
      return picked
        ? { id: picked.provider.id, label: picked.provider.label, kind: picked.provider.kind, baseUrl: picked.provider.baseUrl, model: picked.model.name, modelId: picked.model.id, modelLabel: modelDisplayName(picked.model) }
        : null
    }
    const data = {
      time: now,
      bridge,
      // skinPicture: the hash of its skin's picture, the v of /api/bot/skin.png; null when there is none to fetch
      bot: { name, wantOnline: cfg.bot.wantOnline, skinPicture: cfg.bot.skin ? (skinPictureSource(cfg.bot.skin.value)?.hash ?? null) : null, status, ...(statusError ? { error: statusError } : {}) },
      tasks,
      server,
      // The work line's status (the only one there used to be); the talk line's is in talk
      agent: this.deps.agent.status(),
      talk: this.deps.agent.statusOf?.('talk') ?? null,
      // Which provider and model each line uses (provider is the work line's, kept for interfaces that haven't
      // switched yet)
      lineModels: { talk: lineModel('talk'), work: lineModel('work') },
      provider: lineModel('work'),
      // All models that can be switched to (used by the switcher in the header)
      models: cfg.providers.flatMap((p) => p.models.map((m) => ({ providerId: p.id, providerLabel: p.label, modelId: m.id, label: modelDisplayName(m) }))),
      usage: { today: this.deps.usage.today(now), dailyTokenLimit: cfg.bot.limits.dailyTokenLimit },
      // How many feedback book entries the owner hasn't seen: the number in the navigation
      feedback: { unread: this.deps.feedback.unread() },
      reminders: this.deps.reminders.list(),
      watchers: this.deps.watchers?.list() ?? [],
      history: { turns, hasSummary, estimatedTokens },
      histories: { talk: this.historySize('talk') ?? null, work: this.historySize('work') ?? null },
    }
    this.overviewCache = { at: now, data }
    return data
  }

  /**
   * Helpers: those thinking and those finished recently, and the model they use (chosen by the owner, or the talk
   * line's). undefined for a brain without helpers.
   */
  private helperStatus(limit: number): HelperStatus | undefined {
    const overview = this.deps.agent.helperOverview?.(limit)
    if (!overview) return undefined
    const own = this.deps.config.helperSelection()
    const inUse = this.modelInUse(own ?? this.deps.config.lineSelection('talk'))
    return { ...overview, model: inUse ? { ...inUse, own: own !== undefined } : null }
  }

  private modelInUse(picked: ReturnType<ConfigStore['lineSelection']>): { provider: string; model: string; providerId: string; modelId: string } | undefined {
    return picked && { provider: picked.provider.label, model: picked.model.name, providerId: picked.provider.id, modelId: picked.model.id }
  }

  /** How long a line's history is, and how far it is from compaction. */
  private historySize(line: LineName): HistorySize | undefined {
    const store = line === 'talk' ? this.deps.talkHistory : this.deps.history
    if (!store) return undefined
    const h = store.get()
    const limits = this.deps.config.get().bot.limits
    return {
      turns: h.turns.length,
      hasSummary: h.summary.length > 0,
      // The number compared with the threshold: roughly how large this line's context will be at its next model call
      // (see contextTokens in the agent)
      estimatedTokens: this.deps.agent.contextTokens?.(line) ?? historyTokens(h.summary, h.turns),
      threshold: this.deps.agent.historyThreshold?.(line) ?? (line === 'talk' ? limits.talkHistoryTokenThreshold : limits.historyTokenThreshold),
      ...(h.summaryOf ? { summaryOf: h.summaryOf } : {}),
    }
  }

  /**
   * Full stop (the same thing as the talk line's stop_work, plus stopping the helpers still thinking): cancels all of
   * the body's tasks, stops the routine, and interrupts the step the work line is thinking through.
   */
  private async stopWork(body: Record<string, unknown>): Promise<unknown> {
    if (!this.deps.agent.stopWork) throw new HttpError(501, 'not_supported', N_('This brain cannot stop everything'))
    const reason = textOf(body.reason).trim().slice(0, 300)
    const res = await this.deps.agent.stopWork(reason, 'panel')
    return { ok: res.error === undefined, turn: res.turn !== undefined, routine: res.routine ?? null, tasks: res.tasks.length, dropped: res.dropped, helpers: res.helpers.length, ...(res.error !== undefined ? { error: res.error } : {}) }
  }

  // ── Conversation ──

  private async command(body: Record<string, unknown>): Promise<unknown> {
    const text = textOf(body.text).trim()
    if (text.length === 0) throw bad(N_('The instruction cannot be empty'))
    if (text.length > COMMAND_MAX_CHARS) throw bad(N_('The instruction is too long (at most {{max}} characters)'), { max: COMMAND_MAX_CHARS })
    // If it is offline automatically, bring it up first; the command is handed to it as usual
    await this.deps.comeBack?.(_('The owner sent an instruction from the panel'))
    this.deps.agent.handleEvent({ type: 'panel_command', time: this.now(), text })
    return { ok: true }
  }

  // ── Models: providers (address, type, key) and the models under them are managed separately ──

  /** The providers, and the adapters with their labels and option descriptions in the request's language. */
  private providers(t: Translate): unknown {
    const cfg = this.deps.config.get()
    return {
      providers: cfg.providers.map(maskProvider),
      // The one the work line uses (with a single line, this is simply "the one in use"); which one each line uses is
      // in lines
      activeProviderId: cfg.activeProviderId,
      activeModelId: cfg.activeModelId,
      // The helpers': when the owner hasn't chosen one for them, both ids are empty and followsTalk is true (the talk
      // line's is used)
      lines: {
        talk: { providerId: cfg.talkProviderId, modelId: cfg.talkModelId },
        work: { providerId: cfg.activeProviderId, modelId: cfg.activeModelId },
        helper: { providerId: cfg.helperProviderId, modelId: cfg.helperModelId, followsTalk: cfg.helperProviderId === '' },
      },
      adapters: listAdapters().map((a) => ({
        ...a,
        label: t(a.label),
        ...(a.signIn ? { signIn: t(a.signIn) } : {}),
        ...(a.localHint ? { localHint: t(a.localHint) } : {}),
        ...(a.extraBodyHint ? { extraBodyHint: t(a.extraBodyHint) } : {}),
        options: a.options.map((o) => ({ ...o, description: t(o.description) })),
      })),
    }
  }

  // ── The ChatGPT plan's sign-in ──

  private chatgpt(): ChatGptAccount {
    return found(this.deps.chatgpt, N_('This brain has no ChatGPT sign-in'))
  }

  /**
   * Who is signed in and how a sign-in under way stands. Tokens are never part of it. `owners` is who can direct the
   * bot: each of them causes requests on the plan.
   */
  private chatgptStatus(): unknown {
    return { ...this.chatgpt().status(), owners: this.deps.config.get().bot.owners, usageUrl: USAGE_URL }
  }

  /** The owner agreed to the notice on the panel: recorded with the time, and in the log. */
  private chatgptConsent(body: Record<string, unknown>): unknown {
    if (body.agree !== true) throw bad(N_('agree must be true'))
    const account = this.chatgpt()
    if (!account.status().consent) {
      account.agree()
      this.note(_('The owner agreed on the panel to use their own ChatGPT plan for this bot, including while they are away.'))
    }
    return this.chatgptStatus()
  }

  private async chatgptDo(step: (account: ChatGptAccount) => unknown): Promise<unknown> {
    const account = this.chatgpt()
    try {
      await step(account)
    } catch (e) {
      if (!(e instanceof ChatGptAuthError)) throw e
      throw refusal(CHATGPT_REFUSALS, e.code) ?? new HttpError(502, e.code, N_('The sign-in could not go on: {{message}}'), { message: e.message })
    }
    return this.chatgptStatus()
  }

  private async chatgptLogout(): Promise<unknown> {
    const account = this.chatgpt()
    const was = account.status()
    const { revoked } = await account.signOut()
    if (was.signedIn) this.note(_('Signed out of ChatGPT on the panel; models of the ChatGPT kind cannot be called until someone signs in again.'))
    return { ...(this.chatgptStatus() as object), revoked }
  }

  // ── The sign-ins of the command-line programs run as models (the Antigravity CLI, Claude Code) ──

  /**
   * The routes of one such account: who is signed in, a sign-in that gives a page to open and takes a pasted code,
   * and signing out, which is noted in the log with `signedOutNote`. Every answer is the account's status.
   */
  private cliAccountRoutes(route: string, account: () => CliAccount, signedOutNote: () => string): Record<string, (req: { body: Record<string, unknown> }) => unknown> {
    const after = async (step: (a: CliAccount) => unknown): Promise<unknown> => {
      const a = account()
      await step(a)
      return a.status()
    }
    return {
      [`GET ${route}`]: () => account().status(),
      [`POST ${route}/login`]: () => after((a) => a.startLogin()),
      [`POST ${route}/login/complete`]: ({ body }) => after((a) => a.completeLogin(textOf(body.code))),
      [`POST ${route}/login/cancel`]: () => after((a) => a.cancelLogin()),
      [`POST ${route}/logout`]: async () => {
        const a = account()
        const was = await a.status()
        const signedOut = await a.signOut()
        if (was.signedIn && signedOut) this.note(signedOutNote())
        return { ...(await a.status()), signedOut }
      },
    }
  }

  private findProvider(id: string): StoredProvider {
    return found(this.deps.config.get().providers.find((p) => p.id === id), N_('No such provider'))
  }

  private findModel(provider: StoredProvider, modelId: string): ModelConfig {
    return found(provider.models.find((m) => m.id === modelId), N_('This provider has no such model'))
  }

  /** Creates a provider. Its first model can be brought along with model (and the output limit and so on). */
  private createProvider(body: Record<string, unknown>, t: Translate): unknown {
    const id = `p_${crypto.randomBytes(5).toString('hex')}`
    const provider = mergeProvider(body, undefined, id)
    this.deps.config.update((c) => {
      c.providers.push(provider)
      if (c.activeProviderId === '') c.activeProviderId = id
    })
    return { provider: maskProvider(provider), ...(this.providers(t) as object) }
  }

  private updateProvider(id: string, body: Record<string, unknown>, t: Translate): unknown {
    const provider = mergeProvider(body, this.findProvider(id), id)
    this.deps.config.update((c) => {
      c.providers = c.providers.map((p) => (p.id === id ? provider : p))
    })
    return { provider: maskProvider(provider), ...(this.providers(t) as object) }
  }

  private deleteProvider(id: string, t: Translate): unknown {
    this.findProvider(id)
    this.deps.config.update((c) => {
      c.providers = c.providers.filter((p) => p.id !== id)
      if (c.activeProviderId === id) c.activeProviderId = c.providers[0]?.id ?? ''
    })
    return this.providers(t)
  }

  /**
   * The switch in the header and on the "Models" page: which line changes to which provider's which model. line is
   * talk or work; without it both lines change together. It takes effect from that line's next turn, without a restart.
   * With line helper: which model helpers use; an empty string as providerId means not choosing separately and using
   * the talk line's (following it when it changes). It takes effect from the next one sent off; those thinking go on
   * with the one they started with.
   */
  private useModel(body: Record<string, unknown>, t: Translate): unknown {
    const { line, providerId, modelId } = body
    if (line === 'helper') {
      if (typeof providerId !== 'string') throw bad(N_("providerId is required (an empty string means the talk line's)"))
      if (providerId === '') return this.helpersFollowTalk(t)
      if (typeof modelId !== 'string') throw bad(N_('modelId is required'))
    }
    if (typeof providerId !== 'string' || typeof modelId !== 'string') throw bad(N_('providerId and modelId are required'))
    if (line !== undefined && line !== 'talk' && line !== 'work' && line !== 'helper') throw bad(N_('line can only be talk, work or helper'))
    const provider = this.findProvider(providerId)
    return this.switchTo(t, line ? [line] : ['talk', 'work'], provider, this.findModel(provider, modelId))
  }

  private helpersFollowTalk(t: Translate): unknown {
    const chosen = this.deps.config.get().helperProviderId !== ''
    this.deps.config.update((c) => {
      c.helperProviderId = ''
      c.helperModelId = ''
    })
    if (chosen) this.note(_('The helpers\' model was set back to "same as the talk line" on the panel; it takes effect from the next helper sent out.'))
    return this.providers(t)
  }

  private switchTo(t: Translate, lines: readonly (keyof typeof SELECTION)[], provider: StoredProvider, model: ModelConfig | undefined): unknown {
    const before = this.deps.config.get()
    const modelId = model?.id ?? ''
    const changed = lines.filter((line) => before[SELECTION[line][0]] !== provider.id || before[SELECTION[line][1]] !== modelId)
    this.deps.config.update((c) => {
      for (const line of lines) {
        c[SELECTION[line][0]] = provider.id
        c[SELECTION[line][1]] = modelId
      }
    })
    if (changed.length > 0 && model) {
      const vars = { provider: provider.label, model: modelDisplayName(model) }
      this.note(
        changed.length > 1
          ? _("Both lines' models were switched to {{provider}} / {{model}} on the panel; it takes effect from the next turn.", vars)
          : changed[0] === 'work'
            ? _("The work line's model was switched to {{provider}} / {{model}} on the panel; it takes effect from the next turn.", vars)
            : changed[0] === 'talk'
              ? _("The talk line's model was switched to {{provider}} / {{model}} on the panel; it takes effect from the next turn.", vars)
              : _("The helpers' model was switched to {{provider}} / {{model}} on the panel; it takes effect from the next helper sent out.", vars),
      )
    }
    return this.providers(t)
  }

  /** Model settings submitted by the panel → a valid model config. */
  private modelFrom(body: Record<string, unknown>, provider: StoredProvider, id: string): ModelConfig {
    // The model's name may be given as name or as model (consistent with testing the connection and the old endpoint)
    return accepted(Error, 'bad_request', () => sanitizeModel({ ...body, id, name: body.name ?? body.model }, provider.kind))
  }

  private saveModels(provider: StoredProvider, models: ModelConfig[]): void {
    this.deps.config.update((c) => {
      c.providers = c.providers.map((p) => (p.id === provider.id ? { ...p, models } : p))
    })
  }

  private addModel(providerId: string, body: Record<string, unknown>, t: Translate): unknown {
    const provider = this.findProvider(providerId)
    if (provider.models.length >= MODELS_PER_PROVIDER_MAX) throw bad(N_('A provider holds at most {{max}} models'), { max: MODELS_PER_PROVIDER_MAX })
    const model = this.modelFrom(body, provider, `m_${crypto.randomBytes(4).toString('hex')}`)
    this.saveModels(provider, [...provider.models, model])
    return { model, ...(this.providers(t) as object) }
  }

  private updateModel(providerId: string, modelId: string, body: Record<string, unknown>, t: Translate): unknown {
    const provider = this.findProvider(providerId)
    this.findModel(provider, modelId)
    const model = this.modelFrom(body, provider, modelId)
    this.saveModels(provider, provider.models.map((m) => (m.id === modelId ? model : m)))
    return { model, ...(this.providers(t) as object) }
  }

  /**
   * When the model in use is deleted, the first one left under this provider is used instead; with none left it is
   * "no model configured", without jumping to another provider by itself.
   */
  private deleteModel(providerId: string, modelId: string, t: Translate): unknown {
    const provider = this.findProvider(providerId)
    this.findModel(provider, modelId)
    this.saveModels(provider, provider.models.filter((m) => m.id !== modelId))
    return this.providers(t)
  }

  /**
   * Which provider to use for testing the connection and fetching the model list: with baseUrl it is the draft being
   * filled in on the form (when the key is empty and an id is given, the saved key is used); with only an id it is
   * the saved one.
   */
  private providerFor(body: Record<string, unknown>): StoredProvider {
    const existing = this.deps.config.get().providers.find((p) => p.id === body.id)
    if (existing && body.baseUrl === undefined) return existing
    return mergeProvider({ ...body, models: [] }, existing, existing?.id ?? 'draft')
  }

  /**
   * Tests the connection: a draft that isn't saved yet can be tested too. Which model is tested: modelId names a
   * saved one, otherwise it is the model name and settings in the request.
   */
  private async testProvider(body: Record<string, unknown>): Promise<unknown> {
    const provider = this.providerFor(body)
    const model = typeof body.modelId === 'string' ? this.findModel(provider, body.modelId) : this.modelFrom(body, provider, 'draft')
    return this.deps.testConnection(resolveModel(provider, model))
  }

  // ── AI player ──

  /** The owner's name and rules for the loaded world, as stored (the name may be empty). */
  private worldSettings(): { name: string; rules: string } {
    return this.deps.worldSettings?.get() ?? this.deps.config.get().bot.environment
  }

  /** What is shown as "this world": the owner's name for it, or the save's name while the owner gave none. */
  private environment(): { name: string; rules: string } {
    const set = this.worldSettings()
    return { name: set.name || (this.deps.world?.()?.name ?? ''), rules: set.rules }
  }

  /** The server's time zone as stored (empty: the host's), and the host's zone by name. */
  private serverSettings(): { timezone: string; hostTimezone: string } {
    return { timezone: this.deps.serverSettings?.get().timezone ?? '', hostTimezone: hostTimeZone() }
  }

  private botInfo(): object {
    return {
      bot: { ...this.deps.config.get().bot, environment: this.worldSettings() },
      defaultPersona: defaultPersona(),
      squadRole: this.deps.squad?.role ?? null,
      world: this.deps.world?.() ?? null,
      server: this.serverSettings(),
    }
  }

  private async updateBot(body: Record<string, unknown>): Promise<unknown> {
    check(body, BOT_CHECKS)
    // server.timezone: an IANA zone name, or empty for the host's zone
    const timezone = isRecord(body.server) ? body.server.timezone : undefined
    if (timezone !== undefined && (typeof timezone !== 'string' || (timezone.trim() !== '' && timeZoneNamed(timezone) === undefined))) {
      throw bad(N_('{{zone}} is not a time zone. Give an IANA name such as America/Chicago or Asia/Kolkata, or leave it empty for the zone of the machine the brain runs on.'), {
        zone: typeof timezone === 'string' ? timezone.trim() : JSON.stringify(timezone),
      })
    }
    const list = (v: unknown): string[] | undefined => {
      if (v === undefined) return undefined
      if (typeof v === 'string') return v.split(/[\s,，、]+/).filter((x) => x.length > 0)
      if (Array.isArray(v)) return stringsOf(v)
      throw bad(N_('The name list is in the wrong format'))
    }
    const aliases = list(body.aliases)
    const owners = list(body.owners)
    // The game hears of a new name or skin first: what it refuses is not saved
    const current = this.deps.config.get().bot
    const name = typeof body.name === 'string' && body.name.trim() !== current.name ? body.name.trim() : undefined
    const skin = await this.skinFrom(body.skin, current.skin)
    const game = name !== undefined || skin !== undefined ? await this.applyProfile(current, name, skin) : undefined
    this.deps.config.update((c) => {
      if (name !== undefined) c.bot.name = name
      if (skin !== undefined) c.bot.skin = skin
      if (aliases) c.bot.aliases = aliases
      if (owners) c.bot.owners = owners
      if (typeof body.systemPrompt === 'string') {
        // When it is exactly the default, store it as empty, so it follows the default prompt when that is updated
        // The default persona in any language counts as the default: it then follows the bot's language.
        const submitted = body.systemPrompt.trim()
        c.bot.systemPrompt = LANGUAGES.some((lang) => submitted === defaultPersona(lang).trim()) ? '' : body.systemPrompt
      }
      if (typeof body.job === 'string') c.bot.job = body.job
      for (const part of ['wake', 'limits', 'presence', 'environment'] as const) if (isRecord(body[part]) && !(part === 'environment' && this.deps.worldSettings)) Object.assign(c.bot[part], body[part])
      if (isLanguage(body.language)) c.bot.language = body.language
    })
    // "This world" is saved with the rest of the page, but kept with the world and not in the config
    if (isRecord(body.environment)) this.deps.worldSettings?.set(body.environment)
    // "This server" too: kept in the folder the squad shares, for every bot of the server
    if (typeof timezone === 'string') this.deps.serverSettings?.set({ timezone })
    return { ...this.botInfo(), ...(game ? { game } : {}) }
  }

  /**
   * The skin a PUT asks for: undefined when it is the one it wears already (or none was asked for), null for the
   * default skin, else the account's skin as Mojang gives it now. A lookup that fails says why.
   */
  private async skinFrom(asked: unknown, wearing: BotSkin | null): Promise<BotSkin | null | undefined> {
    if (asked === undefined) return undefined
    const account = textOf(asked).trim()
    if (account === '') return wearing === null ? undefined : null
    const answer = await (this.deps.lookUpSkin ?? lookUpSkin)(account)
    if (!answer.ok) {
      const vars = { account, ...('detail' in answer ? { detail: answer.detail } : {}) }
      throw refusal(SKIN_REFUSALS, answer.reason, vars) ?? new HttpError(502, 'bad_answer', N_('Mojang did not answer with a signed skin: {{detail}}'), vars)
    }
    // The same picture again: nothing to change in the game
    if (wearing && wearing.account.toLowerCase() === answer.skin.account.toLowerCase() && skinTexture(wearing.value) === skinTexture(answer.skin.value)) return undefined
    return answer.skin
  }

  /**
   * Tells the body the new name and/or skin (bot.profile under the name it has now), before anything is saved. Says
   * what came of it in the game: changed there (and whether it rejoined); not there yet; a body too old to change a
   * player, or no game connected, where only the brain's setting changes. What the body refuses is an error.
   */
  private async applyProfile(bot: BotConfig, name: string | undefined, skin: BotSkin | null | undefined): Promise<ProfileOutcome> {
    const changed = { ...(name !== undefined ? { renamed: { was: bot.name, name } } : {}), ...(skin !== undefined ? { skin: skin ? skin.account : null } : {}) }
    if (this.deps.bridgeStatus().state !== 'connected') {
      if (name !== undefined) this.note(_('{{was}} was renamed {{name}} on the panel while the game was not connected, so the game was not told: if a player named {{was}} is there, it stays, and {{name}} comes online as a new player.', { was: bot.name, name }))
      return { state: 'disconnected', ...changed }
    }
    let status: BotStatus
    try {
      status = await this.deps.bridge.botProfile({
        bot: bot.name,
        ...(name !== undefined ? { name } : {}),
        ...(skin !== undefined ? { skin: skin ? { value: skin.value, signature: skin.signature } : null } : {}),
      })
    } catch (e) {
      if (e instanceof BridgeError && e.code === 'unknown_method') {
        if (name !== undefined) this.note(_("{{was}} was renamed {{name}} on the panel, but the game's mod is too old to rename a player: the player named {{was}} stays in the game, and {{name}} comes online as a new player.", { was: bot.name, name }))
        return { state: 'old_body', ...changed }
      }
      // The game has no bot by that name yet: there is no player to keep, the first spawn makes it with these
      if (e instanceof BridgeError && e.code === 'not_found') return { state: 'not_in_game', ...changed }
      if (e instanceof BridgeError && e.code === 'timeout') throw new HttpError(504, 'timeout', N_('The game did not answer in time, so it is not known whether it changed there; nothing was saved. Look at it in the game before trying again.'))
      throw e
    }
    const now = status.name
    if (name !== undefined) this.note(_('{{was}} was renamed {{name}} on the panel; it is the same player in the game.', { was: bot.name, name }))
    if (skin) this.note(_('{{name}} wears the skin of {{account}} now (set on the panel).', { name: now, account: skin.account }))
    else if (skin === null) this.note(_('{{name}} wears the default skin now (set on the panel).', { name: now }))
    return { state: 'applied', online: status.online === true, ...(status.rejoinError ? { rejoinError: status.rejoinError } : {}), ...changed }
  }

  private async spawn(): Promise<unknown> {
    const { bot } = this.deps.config.get()
    const name = bot.name
    // The owner clicked bring online: it no longer counts as "offline automatically"
    this.deps.config.update((c) => {
      c.bot.wantOnline = true
      c.bot.awayIdle = false
    })
    // The body refuses another spawn when it is already online (bad_request: bot is already online), so look first
    let status = await this.deps.bridge.botStatus(name).catch(() => undefined)
    if (!status?.online) {
      status = await this.deps.bridge.botSpawn(spawnParams(bot))
      this.note(_('{{name}} was brought online from the panel.', { name }))
    }
    return { status }
  }

  private async despawn(): Promise<unknown> {
    const name = this.deps.config.get().bot.name
    // The owner clicked take offline: it stays offline until they bring it online by hand. "Offline automatically"
    // goes along with that (it only counts while the owner wants it online, see awayIdle in the config)
    this.deps.config.update((c) => {
      c.bot.wantOnline = false
    })
    await this.deps.bridge.botDespawn(name)
    this.note(_('{{name}} was taken offline from the panel.', { name }))
    return { ok: true }
  }

  private async configureBot(body: Record<string, unknown>): Promise<unknown> {
    const settings: Record<string, unknown> = {}
    for (const key of ['invulnerable', 'hunger', 'defends'] as const) {
      if (typeof body[key] === 'boolean') settings[key] = body[key]
    }
    if (Object.keys(settings).length === 0) throw bad(N_('No settings to change'))
    const res = await this.deps.bridge.botConfigure(this.deps.config.get().bot.name, settings)
    return { settings: res.settings ?? settings }
  }

  private async cancelTask(body: Record<string, unknown>): Promise<unknown> {
    const id = textOf(body.id) || undefined
    // The owner canceled it on the panel, so the model needn't be woken for it
    const name = this.deps.config.get().bot.name
    const res = await this.deps.agent.ownCancel(() => this.deps.bridge.taskCancel(name, id))
    this.note(id ? _('Task {{id}} was canceled on the panel.', { id }) : _('The current task and the queue were canceled on the panel.'))
    return { canceled: res.canceled ?? 0 }
  }

  // ── Manuals: the defaults ship with the code, those the owner wrote (or changed) are in the data directory ──

  private manualList(): unknown {
    const defaults = new Map(this.deps.manuals.defaults().map((m) => [m.name, m]))
    return {
      manuals: this.deps.manuals.list().map((m) => {
        // A default manual the owner changed: include the default's original text too, so the panel can compare and
        // restore
        const original = m.overridesDefault ? defaults.get(m.name) : undefined
        return original ? { ...m, default: { summary: original.summary, body: original.body } } : m
      }),
      limits: { nameMaxChars: MANUAL_NAME_MAX_CHARS, summaryMaxChars: MANUAL_SUMMARY_MAX_CHARS, bodyMaxChars: MANUAL_BODY_MAX_CHARS, maxUserManuals: USER_MANUALS_MAX },
    }
  }

  /**
   * Creates or rewrites one of the owner's manuals. With the same name as a default manual it overrides that default.
   * The name is checked in ManualStore (it can't leave the manuals directory).
   */
  private manualSave(body: Record<string, unknown>): unknown {
    const input = given(readManual(body), N_('name, summary and body are required'))
    const previous = textOf(body.previousName).trim()
    const saved = accepted(ManualError, 'bad_request', () => {
      const saved = this.deps.manuals.save(input)
      // Rename: delete the old one after the new name is saved (if the old one is a default manual it can't be
      // deleted, and the default remains)
      if (previous.length > 0 && previous !== saved.name) this.deps.manuals.remove(previous)
      return saved
    })
    this.note(
      saved.overridesDefault
        ? _('Manual {{name}} was edited on the panel (the edited copy is in use now, not the default).', { name: saved.name })
        : _('Manual {{name}} was saved on the panel.', { name: saved.name }),
    )
    return { saved, ...(this.manualList() as object) }
  }

  /**
   * Deletes the owner's version. When it overrides a default manual, this is "restore the default". Default manuals
   * themselves can't be deleted.
   */
  private manualDelete(body: Record<string, unknown>): unknown {
    const name = given(string(body.name), N_('name is required')).trim()
    const removed = accepted(ManualError, 'bad_request', () => this.deps.manuals.remove(name))
    const restoredDefault = removed && this.deps.manuals.defaults().some((m) => m.name === name)
    if (removed) this.note(restoredDefault ? _('Manual {{name}} was restored to the default on the panel.', { name }) : _('Manual {{name}} was deleted on the panel.', { name }))
    return { removed, restoredDefault, ...(this.manualList() as object) }
  }

  // ── Blueprints: .schematic files on the body, only passed along here ──

  private async blueprints(): Promise<unknown> {
    const res = await this.deps.bridge.blueprintList()
    return { blueprints: res.blueprints ?? [], folder: res.folder ?? '', maxBytes: BLUEPRINT_MAX_BYTES }
  }

  /**
   * A blueprint's name is its file name on the body's side (without the extension). The body checks it too; names
   * with a path are blocked here first so that they never leave this process.
   */
  private blueprintName(raw: unknown): string {
    const name = textOf(raw).trim().replace(/\.schematic$/i, '')
    if (name.length === 0) throw bad(N_('The schematic name is required'))
    if (name.length > BLUEPRINT_NAME_MAX_CHARS || name.startsWith('.') || name.includes('..') || /[/\\:*?"<>|\u0000-\u001f]/.test(name)) {
      throw bad(N_('A schematic name cannot contain a path or any of / \\ : * ? " < > |, cannot start with ., and is at most {{max}} characters'), { max: BLUEPRINT_NAME_MAX_CHARS })
    }
    return name
  }

  /**
   * The browser reads the file as base64 and submits it, and it is passed unchanged to the body's blueprint.put (the
   * same name is overwritten). Whether the file is a usable blueprint is for the body to judge.
   */
  private async uploadBlueprint(body: Record<string, unknown>): Promise<unknown> {
    const name = this.blueprintName(body.name)
    const data = base64Of(body.data, N_('No file content was received'), N_('The file content must be base64'))
    const bytes = Buffer.byteLength(data, 'base64')
    if (bytes > BLUEPRINT_MAX_BYTES) {
      throw new HttpError(413, 'too_large', N_('This file is {{size}} MiB; a schematic is at most {{max}} MiB'), { size: (bytes / 1024 / 1024).toFixed(1), max: BLUEPRINT_MAX_BYTES / 1024 / 1024 })
    }
    const saved = await this.putBlueprint(name, data)
    const vars = { name: saved.name ?? name, blocks: saved.blocks ?? '?', ...(saved.size ?? {}) }
    this.note(
      saved.size
        ? saved.blocks === 1
          ? _('Schematic {{name}} was uploaded on the panel ({{x}}×{{y}}×{{z}}, 1 block).', vars)
          : _('Schematic {{name}} was uploaded on the panel ({{x}}×{{y}}×{{z}}, {{blocks}} blocks).', vars)
        : saved.blocks === 1
          ? _('Schematic {{name}} was uploaded on the panel (1 block).', vars)
          : _('Schematic {{name}} was uploaded on the panel ({{blocks}} blocks).', vars),
    )
    return { saved, ...((await this.blueprints()) as object) }
  }

  private async putBlueprint(name: string, base64: string): ReturnType<BridgeApi['blueprintPut']> {
    try {
      const saved = await this.deps.bridge.blueprintPut(name, base64)
      this.blueprintViews.forget(saved.name ?? name)
      return saved
    } catch (e) {
      // Not a usable blueprint: the body gives the reason, and its words are shown to people as they are
      if (e instanceof BridgeError && e.code === 'bad_request') throw new HttpError(400, 'bad_blueprint', N_('The game side did not accept this schematic: {{message}}'), { message: e.message })
      throw e
    }
  }

  private async deleteBlueprint(body: Record<string, unknown>): Promise<unknown> {
    const name = this.blueprintName(body.name)
    const res = await this.deps.bridge.blueprintRemove(name)
    this.blueprintViews.forget(name)
    const removed = res.removed === true
    if (removed) this.note(_('Schematic {{name}} was deleted on the panel.', { name }))
    return { removed, ...((await this.blueprints()) as object) }
  }

  // ── Drafts: buildings it designed by writing a program, kept on the brain's side and not yet sent to the game ──

  private draftList(): unknown {
    return { drafts: this.deps.design.drafts.list(), max: DRAFTS_MAX }
  }

  private findDraft(name: string | null): NonNullable<ReturnType<DesignWorkspace['drafts']['get']>> {
    return found(this.deps.design.drafts.get(name ?? ''), N_('No such draft'))
  }

  /**
   * The full content of a draft, for the panel to draw its preview: the color and count of each kind of block, with
   * the cells as a sequence of "index, run length" (in the order of .schematic).
   */
  private draftView(name: string | null): unknown {
    const record = this.findDraft(name)
    const { draft } = record
    const design = this.deps.design
    const looks = this.blockLooks()
    const counts = new Map(materialsOf(draft).map((m) => [kindKey(m), m.count]))
    return {
      name: draft.name,
      size: draft.size,
      savedAt: record.savedAt,
      blocks: blockCount(draft),
      kinds: draft.kinds.map((kind) => {
        const key = kindKey(kind)
        const look = looks.of(kind)
        // Colors match the picture. Blocks missing from the color table get a color derived from the name: enough to
        // see they are different blocks, but not their real color
        return { key, name: design.nameOf(kind) ?? null, count: counts.get(key) ?? 0, color: look.top, colorKnown: look.source !== 'hash' }
      }),
      runs: storeDraft(draft).runs,
      program: record.program ?? null,
    }
  }

  /**
   * How blocks look on rough pictures: the same table as for the pictures it (the model) sees. Rebuilt when the color
   * table is replaced (packdata reloaded).
   */
  private blockLooks(): BlockLooks {
    const table = this.deps.design.colors()
    if (this.looks?.table !== table) this.looks = { table, looks: new BlockLooks(table) }
    return this.looks.looks
  }

  /**
   * A picture of a draft (PNG): the same kind it gets with view_draft.
   * view: iso (default) / top / side / layer; from: one of the four corners for iso, one of the four sides for side;
   * layer: which layer; size: the longest side (64–1024); plain=1 gives only the picture without caption and legend
   * (thumbnails in the list).
   */
  private draftPicture({ q, res }: Call): void {
    const record = this.findDraft(q.get('name'))
    const { draft } = record
    // How to view it: read the same way as for blueprint pictures (blueprint-view.ts); a draft's layers are 0 to
    // height - 1
    const { spec, size, plain } = pictureRequest(q, [0, draft.size.y - 1])
    const key = JSON.stringify([draft.name, record.savedAt, spec, size, plain])
    let png = this.draftPictures.get(key)
    if (!png) {
      const title = /^[\x20-\x7e]+$/.test(draft.name) ? `Draft "${draft.name}"` : 'Draft'
      png = accepted(GridError, 'bad_request', () => renderView(gridFromDraft(draft), this.blockLooks(), spec, { maxSize: size, plain, title }).png)
      this.draftPictures.set(key, png)
    }
    // Once a draft is saved again the time in the URL changes (the panel includes savedAt), so a picture at a given
    // URL can safely be cached for a while
    this.send(res, 'image/png', png, { 'Cache-Control': 'private, max-age=60' })
  }

  /**
   * The data for the 3D preview: what is at each position of the box, and how to draw each kind of block (which cell
   * of the atlas its texture is in, or which color). Without nameOf the names in the local packdata are used.
   */
  private model(grid: VoxelGrid, nameOf?: (kind: BlockKind) => string | undefined): Scene {
    const textures = this.deps.textures
    return sceneOf(grid, this.blockLooks(), {
      nameOf: nameOf ?? ((kind) => this.deps.design.nameOf(kind)),
      ...(textures ? { textures, atlasUrl: `/api/textures/atlas.png?v=${encodeURIComponent(textures.version)}` } : {}),
    })
  }

  /** The list of multiblock machines (searched by name). */
  private structureList(query: string): unknown {
    const book = this.deps.structures
    if (!book) return { available: false, total: 0, machines: [] }
    const hits = query.trim().length > 0 ? book.search(query) : book.machines
    return { available: true, total: hits.length, machines: hits.slice(0, 60).map((m) => ({ id: m.id, meta: m.meta, name: m.name, tiers: StructureBook.tiersOf(m) })) }
  }

  /**
   * The structure of a multiblock machine at one tier: material list, description, and the data for the 3D preview
   * (the same kind as for a draft's preview).
   */
  private structureModel(id: string, meta: number, tierText: string | null): unknown {
    const machine = found(this.deps.structures?.get(id, meta), N_('There is no structure for this multiblock'))
    const tiers = StructureBook.tiersOf(machine)
    const tier = tierText === null || tierText === '' ? tiers[0]! : Number(tierText)
    const row = found(StructureBook.rowOf(machine, tier), N_('This machine has no tier {{tier}}; it has: {{tiers}}'), { tier: String(tierText), tiers: tiers.map(String) })
    const grid = accepted(GridError, 'bad_request', () => gridFromBlocks({ x: 0, y: 0, z: 0, sx: row.size[0], sy: row.size[1], sz: row.size[2], palette: row.palette, runs: Array.from(row.runs) }))
    return { id: machine.id, meta: machine.meta, name: machine.name, tier, tiers, sameAs: row.tiers, controller: row.controller, blocks: row.blocks, info: machine.info, structureInfo: machine.structureInfo, ...this.model(grid) }
  }

  /**
   * The 3D preview of a rough picture in the conversation log: the box stored when it was drawn. Images without a
   * box, such as those the owner uploaded, give a 404.
   */
  private pictureModel(id: string): unknown {
    const blocks = found(this.deps.pictures?.blocks(id), N_('This picture has no 3D preview (it may have been cleaned up)'))
    try {
      return this.model(gridFromBlocks(blocks, DRAFT_MAX_SIDE))
    } catch (e) {
      if (e instanceof GridError) throw new HttpError(404, 'not_found', N_('The block data saved with this picture cannot be read'))
      throw e
    }
  }

  /** The image of the texture atlas, unchanged. The URL carries a version, so the browser may keep it for good. */
  private textureAtlas(res: http.ServerResponse): void {
    const textures = this.deps.textures
    let png: Buffer | undefined
    try {
      png = textures?.readPng()
    } catch {
      /* The pictures cannot be read: treat the atlas as absent */
    }
    this.send(res, 'image/png', found(png, N_('There are no block textures')), FOR_GOOD)
  }

  /**
   * The picture of the skin it wears (64×64 PNG), for the panel to draw its face. Fetched from textures.minecraft.net
   * once and kept (skin.ts). An address whose v is the picture's hash may stay in the browser; any other is asked again.
   */
  private async skinPicture({ q, req, res }: Call): Promise<void> {
    const skin = this.deps.config.get().bot.skin
    if (!skin) throw new HttpError(404, 'no_skin', N_('It wears the default skin; there is no skin picture'))
    const source = skinPictureSource(skin.value)
    if (!source) throw new HttpError(404, 'not_mojang', N_('Its skin does not point to a picture on textures.minecraft.net, so the brain does not fetch it'))
    const picture = await this.skinPictures.get(source)
    if (!picture.ok) {
      if (picture.reason === 'unreachable') throw new HttpError(503, 'unreachable', N_('Could not fetch the skin picture from Mojang: {{detail}}'), { detail: picture.detail })
      throw new HttpError(502, 'bad_answer', N_('Mojang did not answer with a skin picture: {{detail}}'), { detail: picture.detail })
    }
    const lasting = q.get('v') === source.hash
    // Asked without the hash (the squad's faces, which know only the bot): the browser asks each time and is told it still has it
    sendKept(req, res, { type: 'image/png', body: picture.png, cache: lasting ? 'private, max-age=604800, immutable' : 'private, no-cache', tag: source.hash })
  }

  /** One image of the item icon atlas, unchanged. */
  private iconSheet({ q, res }: Call): void {
    this.send(res, 'image/png', found(this.live.iconSheet(Number(q.get('n') ?? 0)), N_('No such item icon sheet')), FOR_GOOD)
  }

  /** An image it looked at (from the conversation log). */
  private pictureFile({ q, res }: Call): void {
    const bytes = found(this.deps.pictures?.get(q.get('id') ?? ''), N_('This picture has been cleaned up'))
    this.send(res, pictureMediaType(bytes), bytes, { 'Cache-Control': 'private, max-age=3600' })
  }

  private draftName(raw: unknown): string {
    return given(text(raw), N_('The draft name is required'))
  }

  private draftDelete(body: Record<string, unknown>): unknown {
    const name = this.draftName(body.name)
    const removed = this.deps.design.drafts.remove(name)
    if (removed) this.note(_('Draft {{name}} was deleted on the panel.', { name }))
    return { removed, ...(this.draftList() as object) }
  }

  /**
   * The owner looked at it and is satisfied: publishes the draft from the panel as a blueprint in the game (the same
   * thing as it using publish_draft itself).
   */
  private async draftPublish(body: Record<string, unknown>): Promise<unknown> {
    const name = this.draftName(body.name)
    const { draft } = this.findDraft(name)
    const file = toSchematic(draft)
    if (file.length > SCHEMATIC_MAX_BYTES) throw new HttpError(413, 'too_large', N_('As a schematic this draft is {{size}} MiB; a schematic is at most {{max}} MiB'), { size: (file.length / 1024 / 1024).toFixed(1), max: SCHEMATIC_MAX_BYTES / 1024 / 1024 })
    const saved = await this.putBlueprint(this.blueprintName(name), file.toString('base64'))
    const vars = { name, blocks: saved.blocks ?? '?' }
    this.note(saved.blocks === 1 ? _('Draft {{name}} was published as a schematic on the panel (1 block).', vars) : _('Draft {{name}} was published as a schematic on the panel ({{blocks}} blocks).', vars))
    return { saved }
  }

  // ── Images: uploaded by the owner for pixel art or as references. The browser has already scaled them down and
  // converted them to PNG ──

  private imageList(): unknown {
    return { images: this.deps.design.images.list(), max: IMAGES_MAX, maxSide: IMAGE_MAX_SIDE, maxBytes: IMAGE_MAX_BYTES }
  }

  private imageUpload(body: Record<string, unknown>): unknown {
    const data = base64Of(body.data, N_('No image content was received'), N_('The image content must be base64'))
    const saved = accepted(DesignStoreError, 'bad_image', () => this.deps.design.images.save(textOf(body.name).trim(), Buffer.from(data, 'base64')))
    this.note(_('Image {{name}} was uploaded on the panel ({{width}}×{{height}}).', { name: saved.name, width: saved.width, height: saved.height }))
    return { saved, ...(this.imageList() as object) }
  }

  private imageDelete(body: Record<string, unknown>): unknown {
    const name = textOf(body.name)
    const removed = this.deps.design.images.remove(name)
    if (removed) this.note(_('Image {{name}} was deleted on the panel.', { name }))
    return { removed, ...(this.imageList() as object) }
  }

  // ── Feedback book: feedback it recorded itself while working ──

  /**
   * Filters in the URL: category is one of the five categories, status is new / seen / handled, or open (not handled
   * yet). Unknown values count as absent.
   */
  private feedbackFilter(q: URLSearchParams) {
    return fields({ category: oneOf(...FEEDBACK_CATEGORIES), status: oneOf('new', 'seen', 'handled', 'open') })({ category: q.get('category'), status: q.get('status') })
  }

  /** The list: newest first, only with titles and the like; the attached context is in the details. */
  private feedbackList(q: URLSearchParams): unknown {
    const all = this.deps.feedback.list(this.feedbackFilter(q))
    const shown = all.slice(0, FEEDBACK_LIST_MAX)
    return {
      reports: shown.map((r) => ({ id: r.id, time: r.time, lastTime: r.lastTime, count: r.count, status: r.status, title: r.title, category: r.category })),
      more: all.length - shown.length,
      total: this.deps.feedback.list().length,
      unread: this.deps.feedback.unread(),
    }
  }

  private feedbackEntry(report: FeedbackReport | undefined): FeedbackReport {
    return found(report, N_('The feedback book has no such entry'))
  }

  private feedbackStatus(body: Record<string, unknown>): unknown {
    const { id, status } = given(readFeedbackStatus(body), N_('id and status (new, seen or handled) are required'))
    return { report: this.feedbackEntry(this.deps.feedback.setStatus(id, status)), unread: this.deps.feedback.unread() }
  }

  /**
   * Exports to one JSON file: every entry that matches the filter, with its attached context. The owner hands the
   * whole package to someone else to look at.
   */
  private feedbackExport({ q, res }: Call): void {
    const filter = this.feedbackFilter(q)
    const reports = this.deps.feedback.list(filter)
    const now = new Date(this.now())
    const pad = (n: number): string => String(n).padStart(2, '0')
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
    const text = `${JSON.stringify({ exportedAt: now.toISOString(), bot: this.deps.config.get().bot.name, filter, count: reports.length, reports }, null, 2)}\n`
    this.send(res, 'application/json; charset=utf-8', text, { 'Content-Disposition': `attachment; filename="aiplayer-feedback-${stamp}.json"` })
  }

  // ── Settings: the bridge's port and token file, the panel password ──

  private settings(): unknown {
    const cfg = this.deps.config.get()
    const effective = this.deps.config.bridgeSettings()
    return {
      // Values stored in config.json (these are what the panel changes)
      bridge: { port: cfg.bridge.port, tokenFile: cfg.bridge.tokenFile },
      // Values actually in use (environment variables take precedence)
      effective: {
        host: effective.host,
        port: effective.port,
        tokenFile: effective.tokenFile,
        // Only whether there is a token is said; the token itself isn't shown
        tokenInline: effective.token.length > 0,
        configured: effective.token.length > 0 || effective.tokenFile.length > 0,
      },
      overridden: this.deps.config.overridden(),
      // The game server started this brain and handed it the connection: there is nothing to set
      managed: this.deps.managed === true,
      status: this.deps.bridgeStatus(),
    }
  }

  /**
   * Only the port and the token file path can be changed. The bridge's host isn't changed on the panel: with the host
   * fixed to this machine, even if someone points the token file path at another file, its contents are only sent to
   * a port on this machine.
   */
  private updateBridge(body: Record<string, unknown>): unknown {
    if (this.deps.managed === true) throw new HttpError(409, 'managed', N_('The game server started this brain and gave it the connection to the game: there is nothing to set here'))
    const port = typeof body.port === 'string' && body.port.trim() !== '' ? Number(body.port) : body.port
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw bad(N_('The port must be a whole number from 1 to 65535'))
    }
    if (typeof body.tokenFile !== 'string') throw bad(N_('The token file path is required (it can be empty)'))
    const tokenFile = body.tokenFile.trim()
    if (tokenFile.length > 1000 || /[\0\r\n]/.test(tokenFile)) throw bad(N_('The token file path is not valid'))
    this.deps.config.update((c) => {
      c.bridge.port = port
      c.bridge.tokenFile = tokenFile
    })
    this.note(
      tokenFile
        ? _('The bridge settings were changed on the panel: port {{port}}, token file {{file}}.', { port, file: tokenFile })
        : _('The bridge settings were changed on the panel: port {{port}}, no token file.', { port }),
    )
    return this.settings()
  }

  /**
   * Changes the panel password: the current one has to be given first. Afterwards all old logins are invalid, and
   * this browser gets a new session to go on with.
   */
  private changePassword({ req, res, body }: Call): unknown {
    const key = req.socket.remoteAddress ?? 'unknown'
    const now = this.now()
    const wait = this.limiter.retryAfter(key, now)
    if (wait > 0) throw tooManyAttempts(wait)
    const panel = this.deps.config.get().panel
    if (!checkPassword(body.current, panel.password)) {
      this.limiter.fail(key, now)
      throw new HttpError(403, 'wrong_password', N_('The current password is wrong'))
    }
    const next = textOf(body.next)
    if (next.length < PASSWORD_MIN_CHARS) throw bad(N_('The new password needs at least {{min}} characters'), { min: PASSWORD_MIN_CHARS })
    if (next.length > 200 || next !== next.trim() || /[\0\r\n]/.test(next)) {
      throw bad(N_('The new password cannot start or end with a space or contain a line break, and is at most 200 characters'))
    }
    this.deps.config.update((c) => {
      c.panel.password = next
    })
    this.note(_('The panel password was changed on the panel; every other login is now signed out.'))
    this.startSession(req, res, now)
    return { ok: true }
  }

  // ── Memory ──

  private memoryList(): unknown {
    return {
      notes: this.deps.memory.list(),
      totalChars: this.deps.memory.totalChars(),
      maxChars: this.deps.config.get().bot.limits.memoryMaxChars,
    }
  }

  private memorySet(body: Record<string, unknown>): unknown {
    const { key, text } = given(readNote(body), N_('key and text are required'))
    try {
      this.deps.memory.set(key, text, this.now())
    } catch (e) {
      throw bad(N_('Not saved: {{error}}'), undefined, e)
    }
    // Rename: delete the old key after the new one is saved
    if (typeof body.previousKey === 'string' && body.previousKey.trim() !== key.trim()) {
      this.deps.memory.delete(body.previousKey)
    }
    return this.memoryList()
  }

  private memoryDelete(body: Record<string, unknown>): unknown {
    this.deps.memory.delete(given(string(body.key), N_('key is required')))
    return this.memoryList()
  }
}
