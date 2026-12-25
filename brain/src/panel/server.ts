// The web panel: static pages (the Next.js export built from panel/, static.ts) + the HTTP API. Uses only node:http.
// Authentication: apart from logging in and querying the session, everything under /api/ needs a session; every write
// (non-GET) has its Origin checked.
// API keys can be written but never read: no endpoint returns a complete key.

import { LANGUAGES, N_, TextError, defaultLanguage, isLanguage, languageOf, panelCatalog, translator } from '../i18n/index.ts'
import type { Language, Translate, Vars } from '../i18n/index.ts'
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
import type { ChatGptAccount, ProviderConfig, RemoteModelsResult, TestConnectionResult } from '../llm/index.ts'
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
import type { FeedbackCategory, FeedbackReport, FeedbackStatus, FeedbackStore } from '../store/feedback.ts'
import type { HistoryStore } from '../store/history.ts'
import { MANUAL_BODY_MAX_CHARS, MANUAL_NAME_MAX_CHARS, MANUAL_SUMMARY_MAX_CHARS, ManualError, USER_MANUALS_MAX } from '../store/manuals.ts'
import type { ManualStore } from '../store/manuals.ts'
import type { MemoryStore } from '../store/memory.ts'
import type { Reminder } from '../store/reminders.ts'
import type { SquadStore } from '../store/squad.ts'
import type { Watcher } from '../store/watchers.ts'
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
import type { HelperStatus, MethodsEnv, PanelVars, Reject, TodoPanelAccess } from './data-api.ts'
import type { MethodAccess } from '../tools/methods.ts'
import { CAUSE_ONLY, blueprintRead, guideBooks, guidePage, guideSearch, helperStop, helperView, historyCompact, itemTooltips, logPage, methodsDelete, methodsList, methodsPut, panelStatus, runList, runRecords, todoDelete, todoEdit, todoList } from './data-api.ts'
import type { HistorySize } from './data-api.ts'
import { hostTimeZone, timeZoneNamed } from '../time-zone.ts'
import { errorText, isRecord } from '../util.ts'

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
   * How multiblock machines are built (structures.jsonl in the local packdata). When absent the "Multiblock
   * structures" section says this data is missing.
   */
  structures?: StructureBook
  /** The in-game guide (guide.jsonl in the local packdata). When absent /api/guide says this data is missing. */
  guide?: GuideBook
  /** Base methods (store/methods.ts), and the local packdata used to check an entry. */
  methods?: MethodAccess
  methodsEnv?(): MethodsEnv
  /** The to-do list (store/todo.ts): the one shared by both lines and the owner. When absent /api/todo says so. */
  todo?: TodoPanelAccess
  /**
   * Item tooltips (tooltips.jsonl in the local packdata). When absent /api/items/tooltips says this data is missing.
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

/** An error for people to read: with an HTTP status code, and a message shown directly on the panel. */
/**
 * `message` is an English key (marked with N_), translated into the request's language when it is sent. A list in
 * `vars` is joined with that language's separator; a `cause` (a lower layer's error) fills the key's {{error}}, a
 * TextError by its own key. CAUSE_ONLY as the message passes the cause on as the whole text.
 */
class HttpError extends Error {
  status: number
  code: string
  vars: PanelVars | undefined

  constructor(status: number, code: string, message: string, vars?: PanelVars, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.status = status
    this.code = code
    this.vars = vars
  }
}

/** Endpoints in data-api.ts answer with this on an error. */
const panelReject: Reject = (status, code, message, vars, cause) => {
  throw new HttpError(status, code, message, vars, cause)
}

/** What an error says in one language: a TextError by its key, anything else as it reads. */
/** A lower layer's error in one language: any error that carries its English key (TextError, ManualError) is translated. */
function errorIn(t: Translate, e: unknown): string {
  if (e instanceof TextError) return t(e.key, e.vars)
  if (e instanceof Error && typeof (e as { key?: unknown }).key === 'string') {
    const keyed = e as Error & { key: string; vars?: Vars }
    return t(keyed.key, keyed.vars)
  }
  return errorText(e)
}

/** An HttpError's text in one language. */
function messageIn(t: Translate, e: HttpError): string {
  const vars: Vars = {}
  for (const [name, value] of Object.entries(e.vars ?? {})) vars[name] = typeof value === 'object' ? value.join(t(N_(', '))) : value
  if (e.cause !== undefined) vars.error = errorIn(t, e.cause)
  return t(e.message, vars)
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
  if (!isRecord(input)) throw new HttpError(400, 'bad_request', N_('The request is not valid'))
  const raw: Record<string, unknown> = { ...input, id }
  if (existing && !Array.isArray(raw.models)) {
    raw.models = existing.models
    delete raw.model
  }
  const newKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''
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

  let clean: StoredProvider
  try {
    clean = sanitizeProvider(raw)
  } catch (e) {
    throw new HttpError(400, 'bad_request', CAUSE_ONLY, undefined, e)
  }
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

export class PanelServer {
  private readonly deps: PanelDeps
  private readonly panelFiles: PanelFiles
  private readonly limiter = new LoginLimiter()
  private readonly server: http.Server
  private readonly streams = new Set<http.ServerResponse>()
  /** Drawn draft pictures: the key is "draft name, time saved, how it is viewed, size". */
  private readonly draftPictures = new Map<string, Buffer>()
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

  constructor(deps: PanelDeps) {
    this.deps = deps
    this.live = new PanelLive({ ...deps, now: () => this.now() })
    this.blueprintViews = new BlueprintViews({
      bridge: deps.bridge,
      looks: () => this.blockLooks(),
      localName: (kind) => this.deps.design.nameOf(kind),
      scene: (grid, nameOf) => this.model(grid, nameOf),
      reject: panelReject,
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
    const text = JSON.stringify(body)
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) })
    res.end(text)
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
      const body = Buffer.from(JSON.stringify(panelCatalog(catalog[1])))
      sendKept(req, res, { type: 'application/json; charset=utf-8', body, cache: 'no-cache' })
      return
    }
    this.servePanel(req, res, pathname)
  }

  /** A file of the panel's static export; a page comes with the CSP that lets exactly its own inline scripts run. */
  private servePanel(req: http.IncomingMessage, res: http.ServerResponse, relative: string): void {
    if (!this.panelFiles.built()) throw new HttpError(503, 'panel_not_built', N_('The panel has not been built: run pnpm build:panel in brain/'))
    const found = this.panelFiles.resolve(relative)
    if (!found) throw new HttpError(404, 'not_found', N_('No such page'))
    const body = fs.readFileSync(found.file)
    sendKept(req, res, {
      type: found.type,
      body,
      cache: found.immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      ...(found.policy ? { headers: { 'Content-Security-Policy': found.policy } } : {}),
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
      if (!isRecord(parsed)) throw new Error('not an object')
      return parsed
    } catch {
      throw new HttpError(400, 'bad_request', N_('The request body is not a valid JSON object'))
    }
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

  /** What the game server said instead of doing it, as an answer for the panel. */
  private squadRefused(e: unknown): never {
    if (e instanceof BridgeError) {
      if (e.code === 'unknown_method') throw new HttpError(501, 'old_body', N_("The mod on the game server is from before it ran squads itself: it cannot start or stop a member's brain"))
      if (e.code === 'busy') throw new HttpError(503, 'preparing', N_("The game server is still preparing what a member's brain runs on; try again in a few minutes ({{message}})"), { message: e.message })
      if (e.code === 'denied') throw new HttpError(409, 'refused', N_('The game server refused it: {{message}}'), { message: e.message })
      if (e.code === 'not_found') throw new HttpError(404, 'no_such_bot', N_('There is no such bot in the squad'))
      if (e.code === 'bad_request') throw new HttpError(400, 'bad_request', N_('The game server did not accept it: {{message}}'), { message: e.message })
      if (e.code === 'disconnected') throw new HttpError(503, 'disconnected', N_('The game is not connected'))
    }
    throw e
  }

  /** job, style and skin of a request, within the body's limits. */
  private squadCustomization(body: Record<string, unknown>): SquadCustomization {
    const out: SquadCustomization = {}
    if (body.job !== undefined) {
      if (typeof body.job !== 'string' || body.job.length > SQUAD_JOB_MAX_CHARS) throw new HttpError(400, 'bad_request', N_('A job is text of at most {{max}} characters'), { max: SQUAD_JOB_MAX_CHARS })
      out.job = body.job.trim()
    }
    if (body.style !== undefined) {
      if (typeof body.style !== 'string' || body.style.length > SQUAD_STYLE_MAX_CHARS) throw new HttpError(400, 'bad_request', N_('A speaking style is text of at most {{max}} characters'), { max: SQUAD_STYLE_MAX_CHARS })
      out.style = body.style.trim()
    }
    if (body.skin !== undefined) {
      if (typeof body.skin !== 'string' || (body.skin.trim() !== '' && !isAccountName(body.skin.trim()))) {
        throw new HttpError(400, 'bad_request', N_('A skin is given by the name of a Minecraft account: 1–16 letters, digits or _'))
      }
      out.skin = body.skin.trim()
    }
    return out
  }

  /** Starts a member's brain: { id, job?, style?, skin? } for a stored one, { create: { name, job?, style?, skin? } } for a new one. */
  private async squadStart(body: Record<string, unknown>): Promise<unknown> {
    this.leaderOnly()
    let params: SquadStartParams
    if (isRecord(body.create)) {
      const name = typeof body.create.name === 'string' ? body.create.name.trim() : ''
      if (!isValidPlayerName(name)) throw new HttpError(400, 'bad_request', N_('A name is 1–16 characters with no spaces, slashes or § (it can be Chinese on an offline-mode server)'))
      const custom = this.squadCustomization(body.create)
      // An empty field of the form is one not filled in
      params = { create: { name, ...Object.fromEntries(Object.entries(custom).filter(([, value]) => value !== '')) } }
    } else {
      if (typeof body.id !== 'string' || body.id === '') throw new HttpError(400, 'bad_request', N_('Say which bot: id, or create with a name'))
      const set = this.squadCustomization(body)
      params = { id: body.id, ...(Object.keys(set).length > 0 ? { set } : {}) }
    }
    try {
      const started = await this.deps.bridge.squadStart(params)
      this.squadListed = undefined
      this.deps.log.add({
        kind: 'info',
        text: 'create' in params ? _('{{name}} was created as a new member of the squad and started from the panel.', { name: started.name }) : _("{{name}}'s brain was started from the panel.", { name: started.name }),
      })
      return started
    } catch (e) {
      this.squadRefused(e)
    }
  }

  /** Sends a member out: its body leaves the game and its brain ends. */
  private async squadStop(body: Record<string, unknown>): Promise<unknown> {
    this.leaderOnly()
    if (typeof body.id !== 'string' || body.id === '') throw new HttpError(400, 'bad_request', N_('Say which bot: id'))
    try {
      const name = this.squadListed?.list?.identities.find((m) => m.id === body.id)?.name ?? body.id
      const stopped = await this.deps.bridge.squadStop(body.id)
      this.squadListed = undefined
      this.deps.log.add({ kind: 'info', text: _('{{name}} was sent out from the panel: its body leaves the game and its brain ends.', { name }) })
      return stopped
    } catch (e) {
      this.squadRefused(e)
    }
  }

  /** The request comes from the panel of this bot's leader, which has checked the login and the Origin itself. */
  private fromLeader(req: http.IncomingMessage): boolean {
    const key = req.headers[SQUAD_KEY_HEADER]
    return this.squadKey !== undefined && typeof key === 'string' && safeEqual(key, this.squadKey)
  }

  private productionPlanner(): PlannerWorkspace {
    if (!this.deps.planner) throw new HttpError(503, 'unavailable', N_('This brain has no production planner'))
    return this.deps.planner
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
    if (route === '/events' && method === 'GET') {
      this.openStream(req, res, url)
      return
    }
    if (route === '/images/file' && method === 'GET') {
      this.imageFile(res, url)
      return
    }
    if (route === '/drafts/picture' && method === 'GET') {
      this.draftPicture(res, url)
      return
    }
    if (route === '/blueprints/picture' && method === 'GET') {
      const png = await this.blueprintViews.picture(url.searchParams)
      // The URL carries a version (it changes when the content does), so this can safely be cached for a while;
      // thumbnails in the list don't carry one and are kept for less
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': `private, max-age=${url.searchParams.has('v') ? 600 : 60}` })
      res.end(png)
      return
    }
    if (route === '/pictures/file' && method === 'GET') {
      this.pictureFile(res, url)
      return
    }
    if (route === '/textures/atlas.png' && method === 'GET') {
      this.textureAtlas(res)
      return
    }
    if (route === '/bot/skin.png' && method === 'GET') {
      await this.skinPicture(req, res, url)
      return
    }
    if (route === '/production/export' && method === 'GET') {
      const data = await this.productionPlanner().export(url.searchParams.get('id') ?? '')
      const projectOnly = url.searchParams.get('format') === 'project'
      const text = projectOnly ? JSON.stringify(data.record.project, null, 2) : data.json
      const filename = projectOnly ? `${data.record.id}-project.json` : data.filename
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), 'Content-Disposition': `attachment; filename="${filename}"` })
      res.end(text)
      return
    }
    if (route === '/feedback/export' && method === 'GET') {
      this.feedbackExport(res, url)
      return
    }
    if (route === '/icons/sheet' && method === 'GET') {
      this.iconSheet(res, url)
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
    if (route === '/settings/password' && method === 'PUT') {
      this.changePassword(req, res, body)
      return
    }
    const result = await this.dispatch(method, route, body, url, this.textFor(req))
    this.json(res, 200, result)
  }

  private isSecure(req: http.IncomingMessage): boolean {
    return req.headers['x-forwarded-proto'] === 'https'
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
    res.setHeader(
      'Set-Cookie',
      sessionCookie(createSessionValue(panel.sessionSecret, panel.password, now), { secure: this.isSecure(req), name: sessionCookieName(req) }),
    )
    this.json(res, 200, { ok: true })
  }

  // ── Live log (SSE) ──

  private openStream(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
    const after = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? 0) || 0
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

  /** `t` is the request's language, for what an answer says besides its errors. */
  private async dispatch(method: string, route: string, body: Record<string, unknown>, url: URL, t: Translate): Promise<unknown> {
    const key = `${method} ${route}`
    switch (key) {
      case 'GET /overview':
        return this.overview()
      // Everyone in the squad this bot leads; null for a bot in no squad, and for a member (its leader's panel has them)
      case 'GET /squad':
        return { squad: this.deps.squad?.role === 'leader' ? squadBoard(this.deps.squad, this.now(), await this.squadList()) : null }
      case 'POST /squad/start':
        return this.squadStart(body)
      case 'POST /squad/stop':
        return this.squadStop(body)
      case 'GET /live':
        return this.live.live(t)
      case 'GET /minimap':
        return this.live.minimap(url.searchParams.get('radius'), t)
      case 'GET /items/names':
        return this.live.itemNames(url.searchParams.get('q') ?? '')
      case 'GET /items/tooltips':
        return itemTooltips(this.deps.tooltips, url.searchParams)
      // The next five are the data the panel needs (shapes in "The panel's data API" in docs/BRAIN_SPEC.md),
      // implemented in data-api.ts
      case 'GET /log':
        return logPage(this.deps.log, url.searchParams)
      case 'GET /status':
        return panelStatus(
          {
            agent: this.deps.agent,
            bridge: this.deps.bridge,
            connected: () => this.deps.bridgeStatus().state === 'connected',
            botName: () => this.deps.config.get().bot.name,
            model: (line) => {
              const active = this.deps.config.lineSelection(line)
              return active ? { provider: active.provider.label, model: active.model.name, providerId: active.provider.id, modelId: active.model.id } : undefined
            },
            history: (line) => this.historySize(line),
            awayIdle: () => this.deps.config.get().bot.awayIdle,
            environment: () => this.environment(),
            world: () => this.deps.world?.(),
            ...(this.deps.agent.helperOverview ? { helpers: () => this.helperStatus(8)! } : {}),
          },
          this.now(),
          t,
        )
      // Helpers the talk line sent off: the list (without the course), the whole course of one, stopping one
      case 'GET /helpers': {
        const limit = Math.min(60, Math.max(1, Number(url.searchParams.get('limit') ?? 20) || 20))
        const helpers = this.helperStatus(limit)
        if (!helpers) throw new HttpError(404, 'not_found', N_('This brain has no helpers'))
        return helpers
      }
      case 'GET /helpers/view':
        return helperView(this.deps.agent, url.searchParams, panelReject)
      case 'POST /helpers/stop': {
        const res = helperStop(this.deps.agent, body, panelReject)
        if (res.stopped) this.deps.log.add({ kind: 'info', text: _('Helper {{id}} was stopped on the panel; what it has thought so far goes back to the talk line.', { id: String(body.id).trim() }) })
        return res
      }
      case 'GET /runs':
        return runList(this.deps.runs, url.searchParams)
      case 'GET /runs/records':
        return runRecords(this.deps.runs, url.searchParams, panelReject)
      case 'GET /blueprints/read':
        return blueprintRead(this.deps, url.searchParams, panelReject)
      case 'GET /blueprints/view':
        return this.blueprintViews.view(url.searchParams)
      case 'GET /blueprints/model':
        return this.blueprintViews.model(url.searchParams)
      case 'GET /guide':
        return guideBooks(this.deps.guide, url.searchParams, panelReject)
      case 'GET /guide/search':
        return guideSearch(this.deps.guide, url.searchParams, panelReject)
      case 'GET /guide/page':
        return guidePage(this.deps.guide, url.searchParams, panelReject)
      case 'GET /production':
        return this.productionPlanner().list({ offset: Number(url.searchParams.get('offset') ?? 0), limit: Number(url.searchParams.get('limit') ?? 25) })
      case 'GET /production/record':
        return this.productionPlanner().read(url.searchParams.get('id') ?? '', {
          section: (url.searchParams.get('section') ?? 'summary') as PlannerReadSection,
          offset: Number(url.searchParams.get('offset') ?? 0), limit: Number(url.searchParams.get('limit') ?? 25),
        })
      case 'GET /methods':
        return methodsList(this.deps.methods, this.deps.methodsEnv?.() ?? {})
      case 'PUT /methods':
        return methodsPut(this.deps.methods, body, this.deps.methodsEnv?.() ?? {}, this.now(), panelReject)
      case 'DELETE /methods':
        return methodsDelete(this.deps.methods, body, panelReject)
      case 'GET /todo':
        return todoList(this.deps.todo, this.now())
      case 'POST /todo':
        return todoEdit(this.deps.todo, body, this.now(), panelReject)
      case 'DELETE /todo':
        return todoDelete(this.deps.todo, body, this.now(), panelReject)
      case 'POST /command':
        return this.command(body)
      case 'GET /providers':
        return this.providers(t)
      case 'POST /providers':
        return this.createProvider(body, t)
      case 'POST /providers/test':
        return this.testProvider(body)
      case 'POST /providers/remote-models':
        return this.remoteModels(body)
      case 'POST /models/use':
        return this.useModel(body, t)
      // The ChatGPT plan's sign-in: its state (never a token), the notice agreed to, and the sign-in's steps
      case 'GET /chatgpt':
        return this.chatgptStatus()
      case 'POST /chatgpt/consent':
        return this.chatgptConsent(body)
      case 'POST /chatgpt/welcomed':
        this.chatgpt().welcomed()
        return this.chatgptStatus()
      case 'POST /chatgpt/login':
        return this.chatgptDo(() => this.chatgpt().startLogin({ fresh: body.fresh === true }))
      case 'POST /chatgpt/login/complete':
        return this.chatgptDo(() => this.chatgpt().completeLogin(typeof body.url === 'string' ? body.url : ''))
      case 'POST /chatgpt/login/cancel':
        this.chatgpt().cancelLogin()
        return this.chatgptStatus()
      case 'POST /chatgpt/logout':
        return this.chatgptLogout()
      case 'GET /bot':
        return this.botInfo()
      case 'PUT /bot':
        return this.updateBot(body)
      case 'POST /bot/spawn':
        return this.spawn()
      case 'POST /bot/despawn':
        return this.despawn()
      case 'POST /bot/configure':
        return this.configureBot(body)
      case 'POST /tasks/cancel':
        return this.cancelTask(body)
      case 'POST /routine/stop': {
        // Routine: a program it wrote calls tools step by step in the background. Stopping it also cancels the task
        // it is doing, and the model is woken to look at the result
        const stopped = this.deps.agent.stopRoutine?.() ?? false
        if (stopped) this.deps.log.add({ kind: 'info', text: _('The running routine was stopped on the panel.') })
        this.overviewCache = undefined
        return { stopped }
      }
      case 'POST /work/stop':
        return this.stopWork(body)
      case 'GET /memory':
        return this.memoryList()
      case 'PUT /memory':
        return this.memorySet(body)
      case 'DELETE /memory':
        return this.memoryDelete(body)
      case 'GET /manuals':
        return this.manualList()
      case 'PUT /manuals':
        return this.manualSave(body)
      case 'DELETE /manuals':
        return this.manualDelete(body)
      case 'GET /blueprints':
        return this.blueprints()
      case 'POST /blueprints':
        return this.uploadBlueprint(body)
      case 'DELETE /blueprints':
        return this.deleteBlueprint(body)
      case 'GET /drafts':
        return this.draftList()
      case 'GET /drafts/model':
        return this.draftModel(url.searchParams.get('name') ?? '')
      case 'GET /pictures/model':
        return this.pictureModel(url.searchParams.get('id') ?? '')
      case 'GET /structures':
        return this.structureList(url.searchParams.get('q') ?? '')
      case 'GET /structures/model':
        return this.structureModel(url.searchParams.get('id') ?? '', Number(url.searchParams.get('meta') ?? 0), url.searchParams.get('tier'))
      case 'GET /drafts/view':
        return this.draftView(url.searchParams.get('name') ?? '')
      case 'DELETE /drafts':
        return this.draftDelete(body)
      case 'POST /drafts/publish':
        return this.draftPublish(body)
      case 'GET /feedback':
        return this.feedbackList(url)
      case 'GET /feedback/view':
        return this.feedbackGet(url.searchParams.get('id') ?? '')
      case 'POST /feedback/status':
        return this.feedbackStatus(body)
      case 'GET /images':
        return this.imageList()
      case 'POST /images':
        return this.imageUpload(body)
      case 'DELETE /images':
        return this.imageDelete(body)
      case 'POST /history/clear': {
        // Each line has its own history: line says which one, and without it both are cleared
        const line = body.line
        if (line !== undefined && line !== 'talk' && line !== 'work') throw new HttpError(400, 'bad_request', N_('line can only be talk or work'))
        if (line !== 'talk') this.deps.history.clear()
        if (line !== 'work') this.deps.talkHistory?.clear()
        this.overviewCache = undefined
        this.deps.log.add({
          kind: 'info',
          text:
            line === 'talk'
              ? _("The talk line's conversation history was cleared on the panel (memory is not affected).")
              : line === 'work'
                ? _("The work line's conversation history was cleared on the panel (memory is not affected).")
                : _("Both lines' conversation histories were cleared on the panel (memory is not affected)."),
        })
        return { ok: true }
      }
      case 'POST /history/compact':
        return historyCompact(this.deps.agent, body, panelReject).finally(() => {
          this.overviewCache = undefined
        })
      case 'DELETE /reminders':
        this.overviewCache = undefined
        return { removed: typeof body.id === 'string' && this.deps.reminders.remove(body.id) }
      case 'GET /watchers':
        return { watchers: this.deps.watchers?.list() ?? [] }
      case 'DELETE /watchers':
        this.overviewCache = undefined
        return { removed: typeof body.id === 'string' && (this.deps.watchers?.remove(body.id) ?? false) }
      case 'GET /settings':
        return this.settings()
      case 'PUT /settings/bridge':
        return this.updateBridge(body)
    }

    const m = /^\/providers\/([A-Za-z0-9_-]{1,40})(\/activate)?$/.exec(route)
    if (m) {
      const id = m[1]!
      if (m[2] && method === 'POST') return this.activateProvider(id, t)
      if (!m[2] && method === 'PUT') return this.updateProvider(id, body, t)
      if (!m[2] && method === 'DELETE') return this.deleteProvider(id, t)
    }
    const mm = /^\/providers\/([A-Za-z0-9_-]{1,40})\/models(?:\/([A-Za-z0-9_-]{1,40}))?$/.exec(route)
    if (mm) {
      const [, providerId, modelId] = mm
      if (modelId === undefined && method === 'POST') return this.addModel(providerId!, body, t)
      if (modelId !== undefined && method === 'PUT') return this.updateModel(providerId!, modelId, body, t)
      if (modelId !== undefined && method === 'DELETE') return this.deleteModel(providerId!, modelId, t)
    }
    throw new HttpError(404, 'not_found', N_('No such endpoint'))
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

    const active = this.deps.config.activeSelection()
    const h = this.deps.history.get()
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
      provider: active
        ? {
            id: active.provider.id,
            label: active.provider.label,
            kind: active.provider.kind,
            baseUrl: active.provider.baseUrl,
            model: active.model.name,
            modelId: active.model.id,
            modelLabel: modelDisplayName(active.model),
          }
        : null,
      // All models that can be switched to (used by the switcher in the header)
      models: cfg.providers.flatMap((p) => p.models.map((m) => ({ providerId: p.id, providerLabel: p.label, modelId: m.id, label: modelDisplayName(m) }))),
      usage: { today: this.deps.usage.today(now), dailyTokenLimit: cfg.bot.limits.dailyTokenLimit },
      // How many feedback book entries the owner hasn't seen: the number in the navigation
      feedback: { unread: this.deps.feedback.unread() },
      reminders: this.deps.reminders.list(),
      watchers: this.deps.watchers?.list() ?? [],
      history: { turns: h.turns.length, hasSummary: h.summary.length > 0, estimatedTokens: this.deps.agent.contextTokens?.('work') ?? historyTokens(h.summary, h.turns) },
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
    const picked = own ?? this.deps.config.lineSelection('talk')
    return { ...overview, model: picked ? { provider: picked.provider.label, model: picked.model.name, providerId: picked.provider.id, modelId: picked.model.id, own: own !== undefined } : null }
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
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 300) : ''
    const res = await this.deps.agent.stopWork(reason, 'panel')
    this.overviewCache = undefined
    return { ok: res.error === undefined, turn: res.turn !== undefined, routine: res.routine ?? null, tasks: res.tasks.length, dropped: res.dropped, helpers: res.helpers.length, ...(res.error !== undefined ? { error: res.error } : {}) }
  }

  // ── Conversation ──

  private async command(body: Record<string, unknown>): Promise<unknown> {
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (text.length === 0) throw new HttpError(400, 'bad_request', N_('The instruction cannot be empty'))
    if (text.length > COMMAND_MAX_CHARS) throw new HttpError(400, 'bad_request', N_('The instruction is too long (at most {{max}} characters)'), { max: COMMAND_MAX_CHARS })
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
    if (!this.deps.chatgpt) throw new HttpError(404, 'not_found', N_('This brain has no ChatGPT sign-in'))
    return this.deps.chatgpt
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
    if (body.agree !== true) throw new HttpError(400, 'bad_request', N_('agree must be true'))
    const account = this.chatgpt()
    if (!account.status().consent) {
      account.agree()
      this.deps.log.add({ kind: 'info', text: _('The owner agreed on the panel to use their own ChatGPT plan for this bot, including while they are away.') })
    }
    return this.chatgptStatus()
  }

  private async chatgptDo(step: () => Promise<unknown>): Promise<unknown> {
    try {
      await step()
    } catch (e) {
      if (!(e instanceof ChatGptAuthError)) throw e
      if (e.code === 'consent_required') throw new HttpError(409, e.code, N_('Agree to the notice first'))
      if (e.code === 'no_login') throw new HttpError(409, e.code, N_('No sign-in is waiting; start it again'))
      if (e.code === 'not_callback') throw new HttpError(400, e.code, N_('That is not the address this sign-in ends on. Copy the whole address from the browser\'s address bar: it starts with http://127.0.0.1'))
      if (e.code === 'state_mismatch') throw new HttpError(400, e.code, N_('That address belongs to another sign-in attempt. Open the link shown now and copy the address it ends on'))
      throw new HttpError(502, e.code, N_('The sign-in could not go on: {{message}}'), { message: e.message })
    }
    return this.chatgptStatus()
  }

  private async chatgptLogout(): Promise<unknown> {
    const account = this.chatgpt()
    const was = account.status()
    const { revoked } = await account.signOut()
    if (was.signedIn) this.deps.log.add({ kind: 'info', text: _('Signed out of ChatGPT on the panel; models of the ChatGPT kind cannot be called until someone signs in again.') })
    return { ...(this.chatgptStatus() as object), revoked }
  }

  private findProvider(id: string): StoredProvider {
    const p = this.deps.config.get().providers.find((x) => x.id === id)
    if (!p) throw new HttpError(404, 'not_found', N_('No such provider'))
    return p
  }

  private findModel(provider: StoredProvider, modelId: string): ModelConfig {
    const m = provider.models.find((x) => x.id === modelId)
    if (!m) throw new HttpError(404, 'not_found', N_('This provider has no such model'))
    return m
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

  /** Switches to this provider (using the first model under it). useModel is for choosing a specific model. */
  private activateProvider(id: string, t: Translate): unknown {
    const provider = this.findProvider(id)
    return this.switchTo(t, provider, provider.models[0])
  }

  /**
   * The switch in the header and on the "Models" page: which line changes to which provider's which model. line is
   * talk or work; without it both lines change together.
   * It takes effect from that line's next turn, without a restart.
   */
  private useModel(body: Record<string, unknown>, t: Translate): unknown {
    if (body.line === 'helper') return this.useHelperModel(body, t)
    if (typeof body.providerId !== 'string' || typeof body.modelId !== 'string') throw new HttpError(400, 'bad_request', N_('providerId and modelId are required'))
    if (body.line !== undefined && body.line !== 'talk' && body.line !== 'work') throw new HttpError(400, 'bad_request', N_('line can only be talk, work or helper'))
    const provider = this.findProvider(body.providerId)
    return this.switchTo(t, provider, this.findModel(provider, body.modelId), body.line)
  }

  /**
   * Which model helpers use: { line: 'helper', providerId, modelId }; an empty string as providerId means not
   * choosing separately and using the talk line's (following it when it changes).
   * It takes effect from the next one sent off; those thinking go on with the one they started with.
   */
  private useHelperModel(body: Record<string, unknown>, t: Translate): unknown {
    if (typeof body.providerId !== 'string') throw new HttpError(400, 'bad_request', N_("providerId is required (an empty string means the talk line's)"))
    const before = this.deps.config.get()
    if (body.providerId === '') {
      this.deps.config.update((c) => {
        c.helperProviderId = ''
        c.helperModelId = ''
      })
      if (before.helperProviderId !== '') this.deps.log.add({ kind: 'info', text: _('The helpers\' model was set back to "same as the talk line" on the panel; it takes effect from the next helper sent out.') })
      this.overviewCache = undefined
      return this.providers(t)
    }
    if (typeof body.modelId !== 'string') throw new HttpError(400, 'bad_request', N_('modelId is required'))
    const provider = this.findProvider(body.providerId)
    const model = this.findModel(provider, body.modelId)
    this.deps.config.update((c) => {
      c.helperProviderId = provider.id
      c.helperModelId = model.id
    })
    if (before.helperProviderId !== provider.id || before.helperModelId !== model.id) {
      this.deps.log.add({ kind: 'info', text: _("The helpers' model was switched to {{provider}} / {{model}} on the panel; it takes effect from the next helper sent out.", { provider: provider.label, model: modelDisplayName(model) }) })
    }
    this.overviewCache = undefined
    return this.providers(t)
  }

  private switchTo(t: Translate, provider: StoredProvider, model: ModelConfig | undefined, line?: LineName): unknown {
    const before = this.deps.config.get()
    const modelId = model?.id ?? ''
    const workChanged = line !== 'talk' && (before.activeProviderId !== provider.id || before.activeModelId !== modelId)
    const talkChanged = line !== 'work' && (before.talkProviderId !== provider.id || before.talkModelId !== modelId)
    this.deps.config.update((c) => {
      if (line !== 'talk') {
        c.activeProviderId = provider.id
        c.activeModelId = modelId
      }
      if (line !== 'work') {
        c.talkProviderId = provider.id
        c.talkModelId = modelId
      }
    })
    this.overviewCache = undefined
    if ((workChanged || talkChanged) && model) {
      const vars = { provider: provider.label, model: modelDisplayName(model) }
      const text =
        workChanged && talkChanged
          ? _("Both lines' models were switched to {{provider}} / {{model}} on the panel; it takes effect from the next turn.", vars)
          : workChanged
            ? _("The work line's model was switched to {{provider}} / {{model}} on the panel; it takes effect from the next turn.", vars)
            : _("The talk line's model was switched to {{provider}} / {{model}} on the panel; it takes effect from the next turn.", vars)
      this.deps.log.add({ kind: 'info', text })
    }
    return this.providers(t)
  }

  /** Model settings submitted by the panel → a valid model config. */
  private modelFrom(body: Record<string, unknown>, provider: StoredProvider, id: string): ModelConfig {
    try {
      // The model's name may be given as name or as model (consistent with testing the connection and the old
      // endpoint)
      return sanitizeModel({ ...body, id, name: body.name ?? body.model }, provider.kind)
    } catch (e) {
      throw new HttpError(400, 'bad_request', CAUSE_ONLY, undefined, e)
    }
  }

  private saveModels(provider: StoredProvider, models: ModelConfig[]): void {
    this.deps.config.update((c) => {
      c.providers = c.providers.map((p) => (p.id === provider.id ? { ...p, models } : p))
    })
    this.overviewCache = undefined
  }

  private addModel(providerId: string, body: Record<string, unknown>, t: Translate): unknown {
    const provider = this.findProvider(providerId)
    if (provider.models.length >= MODELS_PER_PROVIDER_MAX) throw new HttpError(400, 'bad_request', N_('A provider holds at most {{max}} models'), { max: MODELS_PER_PROVIDER_MAX })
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
    const id = typeof body.id === 'string' ? body.id : ''
    const existing = id.length > 0 ? this.deps.config.get().providers.find((p) => p.id === id) : undefined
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

  /**
   * Asks the API which models it has, to choose from when filling in the model name. Failing to get them (the API
   * doesn't have this feature, the key is wrong, the network is down) isn't an error: the result says why, and the
   * name can still be typed by hand.
   */
  private async remoteModels(body: Record<string, unknown>): Promise<unknown> {
    const provider = this.providerFor(body)
    return this.deps.listModels({ ...resolveModel(provider, { id: 'draft', name: '', label: '' }) })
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

  private botInfo(bot: BotConfig = this.deps.config.get().bot): {
    bot: BotConfig
    defaultPersona: string
    squadRole: string | null
    world: World | null
    server: { timezone: string; hostTimezone: string }
  } {
    return {
      bot: { ...bot, environment: this.worldSettings() },
      defaultPersona: defaultPersona(),
      squadRole: this.deps.squad?.role ?? null,
      world: this.deps.world?.() ?? null,
      server: this.serverSettings(),
    }
  }

  private async updateBot(body: Record<string, unknown>): Promise<unknown> {
    if (body.name !== undefined && (typeof body.name !== 'string' || !isValidPlayerName(body.name.trim()))) {
      throw new HttpError(400, 'bad_request', N_('A name is 1–16 characters with no spaces, slashes or § (it can be Chinese on an offline-mode server)'))
    }
    // skin: the name of the Minecraft account whose skin it wears; null or empty for the default skin
    if (body.skin !== undefined && body.skin !== null && (typeof body.skin !== 'string' || (body.skin.trim() !== '' && !isAccountName(body.skin.trim())))) {
      throw new HttpError(400, 'bad_request', N_('A skin is given by the name of a Minecraft account: 1–16 letters, digits or _'))
    }
    if (body.systemPrompt !== undefined && typeof body.systemPrompt !== 'string') {
      throw new HttpError(400, 'bad_request', N_('The persona prompt must be text'))
    }
    if (body.job !== undefined && (typeof body.job !== 'string' || body.job.trim().length > JOB_MAX_CHARS)) {
      throw new HttpError(400, 'bad_request', N_('A job is text of at most {{max}} characters'), { max: JOB_MAX_CHARS })
    }
    if (body.language !== undefined && !isLanguage(body.language)) {
      throw new HttpError(400, 'bad_request', N_('language must be one of: {{languages}}'), { languages: LANGUAGES })
    }
    // server.timezone: an IANA zone name, or empty for the host's zone
    const timezone = isRecord(body.server) ? body.server.timezone : undefined
    if (timezone !== undefined && (typeof timezone !== 'string' || (timezone.trim() !== '' && timeZoneNamed(timezone) === undefined))) {
      throw new HttpError(400, 'bad_request', N_('{{zone}} is not a time zone. Give an IANA name such as America/Chicago or Asia/Kolkata, or leave it empty for the zone of the machine the brain runs on.'), {
        zone: typeof timezone === 'string' ? timezone.trim() : JSON.stringify(timezone),
      })
    }
    const list = (v: unknown): string[] | undefined => {
      if (v === undefined) return undefined
      if (typeof v === 'string') return v.split(/[\s,，、]+/).filter((x) => x.length > 0)
      if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string')
      throw new HttpError(400, 'bad_request', N_('The name list is in the wrong format'))
    }
    const aliases = list(body.aliases)
    const owners = list(body.owners)
    // The game hears of a new name or skin first: what it refuses is not saved
    const current = this.deps.config.get().bot
    const name = typeof body.name === 'string' && body.name.trim() !== current.name ? body.name.trim() : undefined
    const skin = await this.skinFrom(body.skin, current.skin)
    const game = name !== undefined || skin !== undefined ? await this.applyProfile(current, name, skin) : undefined
    const next = this.deps.config.update((c) => {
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
      if (isRecord(body.wake)) Object.assign(c.bot.wake, body.wake)
      if (isRecord(body.limits)) Object.assign(c.bot.limits, body.limits)
      if (isRecord(body.presence)) Object.assign(c.bot.presence, body.presence)
      if (isRecord(body.environment) && !this.deps.worldSettings) Object.assign(c.bot.environment, body.environment)
      if (isLanguage(body.language)) c.bot.language = body.language
    })
    // "This world" is saved with the rest of the page, but kept with the world and not in the config
    if (isRecord(body.environment)) this.deps.worldSettings?.set(body.environment)
    // "This server" too: kept in the folder the squad shares, for every bot of the server
    if (typeof timezone === 'string') this.deps.serverSettings?.set({ timezone })
    if (game) this.overviewCache = undefined
    return { ...this.botInfo(next.bot), ...(game ? { game } : {}) }
  }

  /**
   * The skin a PUT asks for: undefined when it is the one it wears already (or none was asked for), null for the
   * default skin, else the account's skin as Mojang gives it now. A lookup that fails says why.
   */
  private async skinFrom(asked: unknown, wearing: BotSkin | null): Promise<BotSkin | null | undefined> {
    if (asked === undefined) return undefined
    const account = typeof asked === 'string' ? asked.trim() : ''
    if (account === '') return wearing === null ? undefined : null
    const found = await (this.deps.lookUpSkin ?? lookUpSkin)(account)
    if (!found.ok) {
      if (found.reason === 'no_account') throw new HttpError(404, 'no_account', N_('There is no Minecraft account named {{account}}'), { account })
      if (found.reason === 'default_skin') throw new HttpError(409, 'default_skin', N_('The account {{account}} wears the default skin; there is no skin of its own to take'), { account })
      if (found.reason === 'unreachable') throw new HttpError(503, 'unreachable', N_('Could not ask Mojang for the skin: {{detail}}'), { detail: found.detail })
      throw new HttpError(502, 'bad_answer', N_('Mojang did not answer with a signed skin: {{detail}}'), { detail: found.detail })
    }
    // The same picture again: nothing to change in the game
    if (wearing && wearing.account.toLowerCase() === found.skin.account.toLowerCase() && skinTexture(wearing.value) === skinTexture(found.skin.value)) return undefined
    return found.skin
  }

  /**
   * Tells the body the new name and/or skin (bot.profile under the name it has now), before anything is saved. Says
   * what came of it in the game: changed there (and whether it rejoined); not there yet; a body too old to change a
   * player, or no game connected, where only the brain's setting changes. What the body refuses is an error.
   */
  private async applyProfile(bot: BotConfig, name: string | undefined, skin: BotSkin | null | undefined): Promise<ProfileOutcome> {
    const changed = { ...(name !== undefined ? { renamed: { was: bot.name, name } } : {}), ...(skin !== undefined ? { skin: skin ? skin.account : null } : {}) }
    const log = (text: string) => this.deps.log.add({ kind: 'info', text })
    if (this.deps.bridgeStatus().state !== 'connected') {
      if (name !== undefined) log(_('{{was}} was renamed {{name}} on the panel while the game was not connected, so the game was not told: if a player named {{was}} is there, it stays, and {{name}} comes online as a new player.', { was: bot.name, name }))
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
        if (name !== undefined) log(_("{{was}} was renamed {{name}} on the panel, but the game's mod is too old to rename a player: the player named {{was}} stays in the game, and {{name}} comes online as a new player.", { was: bot.name, name }))
        return { state: 'old_body', ...changed }
      }
      // The game has no bot by that name yet: there is no player to keep, the first spawn makes it with these
      if (e instanceof BridgeError && e.code === 'not_found') return { state: 'not_in_game', ...changed }
      if (e instanceof BridgeError && e.code === 'timeout') throw new HttpError(504, 'timeout', N_('The game did not answer in time, so it is not known whether it changed there; nothing was saved. Look at it in the game before trying again.'))
      throw e
    }
    const now = status.name
    if (name !== undefined) log(_('{{was}} was renamed {{name}} on the panel; it is the same player in the game.', { was: bot.name, name }))
    if (skin) log(_('{{name}} wears the skin of {{account}} now (set on the panel).', { name: now, account: skin.account }))
    else if (skin === null) log(_('{{name}} wears the default skin now (set on the panel).', { name: now }))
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
      this.deps.log.add({ kind: 'info', text: _('{{name}} was brought online from the panel.', { name }) })
    }
    this.overviewCache = undefined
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
    this.overviewCache = undefined
    this.deps.log.add({ kind: 'info', text: _('{{name}} was taken offline from the panel.', { name }) })
    return { ok: true }
  }

  private async configureBot(body: Record<string, unknown>): Promise<unknown> {
    const settings: Record<string, unknown> = {}
    for (const key of ['invulnerable', 'hunger'] as const) {
      if (typeof body[key] === 'boolean') settings[key] = body[key]
    }
    if (Object.keys(settings).length === 0) throw new HttpError(400, 'bad_request', N_('No settings to change'))
    const res = await this.deps.bridge.botConfigure(this.deps.config.get().bot.name, settings)
    this.overviewCache = undefined
    return { settings: res.settings ?? settings }
  }

  private async cancelTask(body: Record<string, unknown>): Promise<unknown> {
    const id = typeof body.id === 'string' && body.id.length > 0 ? body.id : undefined
    // The owner canceled it on the panel, so the model needn't be woken for it
    const name = this.deps.config.get().bot.name
    const res = await this.deps.agent.ownCancel(() => this.deps.bridge.taskCancel(name, id))
    this.overviewCache = undefined
    this.deps.log.add({ kind: 'info', text: id ? _('Task {{id}} was canceled on the panel.', { id }) : _('The current task and the queue were canceled on the panel.') })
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
    if (typeof body.name !== 'string' || typeof body.summary !== 'string' || typeof body.body !== 'string') {
      throw new HttpError(400, 'bad_request', N_('name, summary and body are required'))
    }
    const previous = typeof body.previousName === 'string' ? body.previousName.trim() : ''
    try {
      const saved = this.deps.manuals.save({ name: body.name, summary: body.summary, body: body.body })
      // Rename: delete the old one after the new name is saved (if the old one is a default manual it can't be
      // deleted, and the default remains)
      if (previous.length > 0 && previous !== saved.name) this.deps.manuals.remove(previous)
      this.deps.log.add({
        kind: 'info',
        text: saved.overridesDefault
          ? _('Manual {{name}} was edited on the panel (the edited copy is in use now, not the default).', { name: saved.name })
          : _('Manual {{name}} was saved on the panel.', { name: saved.name }),
      })
      return { saved, ...(this.manualList() as object) }
    } catch (e) {
      if (e instanceof ManualError) throw new HttpError(400, 'bad_request', CAUSE_ONLY, undefined, e)
      throw e
    }
  }

  /**
   * Deletes the owner's version. When it overrides a default manual, this is "restore the default". Default manuals
   * themselves can't be deleted.
   */
  private manualDelete(body: Record<string, unknown>): unknown {
    if (typeof body.name !== 'string') throw new HttpError(400, 'bad_request', N_('name is required'))
    const name = body.name.trim()
    let removed: boolean
    try {
      removed = this.deps.manuals.remove(name)
    } catch (e) {
      if (e instanceof ManualError) throw new HttpError(400, 'bad_request', CAUSE_ONLY, undefined, e)
      throw e
    }
    const restoredDefault = removed && this.deps.manuals.defaults().some((m) => m.name === name)
    if (removed) this.deps.log.add({ kind: 'info', text: restoredDefault ? _('Manual {{name}} was restored to the default on the panel.', { name }) : _('Manual {{name}} was deleted on the panel.', { name }) })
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
    const name = typeof raw === 'string' ? raw.trim().replace(/\.schematic$/i, '') : ''
    if (name.length === 0) throw new HttpError(400, 'bad_request', N_('The schematic name is required'))
    if (name.length > BLUEPRINT_NAME_MAX_CHARS || name.startsWith('.') || name.includes('..') || /[/\\:*?"<>|\u0000-\u001f]/.test(name)) {
      throw new HttpError(400, 'bad_request', N_('A schematic name cannot contain a path or any of / \\ : * ? " < > |, cannot start with ., and is at most {{max}} characters'), { max: BLUEPRINT_NAME_MAX_CHARS })
    }
    return name
  }

  /**
   * The browser reads the file as base64 and submits it, and it is passed unchanged to the body's blueprint.put (the
   * same name is overwritten). Whether the file is a usable blueprint is for the body to judge.
   */
  private async uploadBlueprint(body: Record<string, unknown>): Promise<unknown> {
    const name = this.blueprintName(body.name)
    const data = typeof body.data === 'string' ? body.data : ''
    if (data.length === 0) throw new HttpError(400, 'bad_request', N_('No file content was received'))
    if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new HttpError(400, 'bad_request', N_('The file content must be base64'))
    const bytes = (data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
    if (bytes > BLUEPRINT_MAX_BYTES) {
      throw new HttpError(413, 'too_large', N_('This file is {{size}} MiB; a schematic is at most {{max}} MiB'), { size: (bytes / 1024 / 1024).toFixed(1), max: BLUEPRINT_MAX_BYTES / 1024 / 1024 })
    }
    let saved: Awaited<ReturnType<BridgeApi['blueprintPut']>>
    try {
      saved = await this.deps.bridge.blueprintPut(name, data)
    } catch (e) {
      // Not a usable blueprint: the body gives the reason, and its words are shown to people as they are
      if (e instanceof BridgeError && e.code === 'bad_request') throw new HttpError(400, 'bad_blueprint', N_('The game side did not accept this schematic: {{message}}'), { message: e.message })
      throw e
    }
    this.blueprintViews.forget(saved.name ?? name)
    const vars = { name: saved.name ?? name, blocks: saved.blocks ?? '?', ...(saved.size ?? {}) }
    const text = saved.size
      ? saved.blocks === 1
        ? _('Schematic {{name}} was uploaded on the panel ({{x}}×{{y}}×{{z}}, 1 block).', vars)
        : _('Schematic {{name}} was uploaded on the panel ({{x}}×{{y}}×{{z}}, {{blocks}} blocks).', vars)
      : saved.blocks === 1
        ? _('Schematic {{name}} was uploaded on the panel (1 block).', vars)
        : _('Schematic {{name}} was uploaded on the panel ({{blocks}} blocks).', vars)
    this.deps.log.add({ kind: 'info', text })
    return { saved, ...((await this.blueprints()) as object) }
  }

  private async deleteBlueprint(body: Record<string, unknown>): Promise<unknown> {
    const name = this.blueprintName(body.name)
    const res = await this.deps.bridge.blueprintRemove(name)
    this.blueprintViews.forget(name)
    const removed = res.removed === true
    if (removed) this.deps.log.add({ kind: 'info', text: _('Schematic {{name}} was deleted on the panel.', { name }) })
    return { removed, ...((await this.blueprints()) as object) }
  }

  // ── Drafts: buildings it designed by writing a program, kept on the brain's side and not yet sent to the game ──

  private draftList(): unknown {
    return { drafts: this.deps.design.drafts.list(), max: DRAFTS_MAX }
  }

  /**
   * The full content of a draft, for the panel to draw its preview: the color and count of each kind of block, with
   * the cells as a sequence of "index, run length" (in the order of .schematic).
   */
  private draftView(name: string): unknown {
    const record = this.deps.design.drafts.get(name)
    if (!record) throw new HttpError(404, 'not_found', N_('No such draft'))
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
  private draftPicture(res: http.ServerResponse, url: URL): void {
    const q = url.searchParams
    const record = this.deps.design.drafts.get(q.get('name') ?? '')
    if (!record) throw new HttpError(404, 'not_found', N_('No such draft'))
    const { draft } = record
    // How to view it: read the same way as for blueprint pictures (blueprint-view.ts); a draft's layers are 0 to
    // height - 1
    const { spec, size, plain } = pictureRequest(q, [0, draft.size.y - 1], panelReject)
    const key = JSON.stringify([draft.name, record.savedAt, spec, size, plain])
    let png = this.draftPictures.get(key)
    if (!png) {
      try {
        png = renderView(gridFromDraft(draft), this.blockLooks(), spec, { maxSize: size, plain, title: /^[\x20-\x7e]+$/.test(draft.name) ? `Draft "${draft.name}"` : 'Draft' }).png
      } catch (e) {
        if (e instanceof GridError) throw new HttpError(400, 'bad_request', CAUSE_ONLY, undefined, e)
        throw e
      }
      this.draftPictures.set(key, png)
      // When full, drop the one put in earliest
      if (this.draftPictures.size > DRAFT_PICTURES_CACHED) this.draftPictures.delete(this.draftPictures.keys().next().value!)
    }
    // Once a draft is saved again the time in the URL changes (the panel includes savedAt), so a picture at a given
    // URL can safely be cached for a while
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'private, max-age=60' })
    res.end(png)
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
    const machine = this.deps.structures?.get(id, meta)
    if (!machine) throw new HttpError(404, 'not_found', N_('There is no structure for this multiblock'))
    const tiers = StructureBook.tiersOf(machine)
    const tier = tierText === null || tierText === '' ? tiers[0]! : Number(tierText)
    const row = StructureBook.rowOf(machine, tier)
    if (!row) throw new HttpError(404, 'not_found', N_('This machine has no tier {{tier}}; it has: {{tiers}}'), { tier: String(tierText), tiers: tiers.map(String) })
    let grid: VoxelGrid
    try {
      grid = gridFromBlocks({ x: 0, y: 0, z: 0, sx: row.size[0], sy: row.size[1], sz: row.size[2], palette: row.palette, runs: Array.from(row.runs) })
    } catch (e) {
      if (e instanceof GridError) throw new HttpError(400, 'bad_request', CAUSE_ONLY, undefined, e)
      throw e
    }
    return { id: machine.id, meta: machine.meta, name: machine.name, tier, tiers, sameAs: row.tiers, controller: row.controller, blocks: row.blocks, info: machine.info, structureInfo: machine.structureInfo, ...this.model(grid) }
  }

  private draftModel(name: string): unknown {
    const record = this.deps.design.drafts.get(name)
    if (!record) throw new HttpError(404, 'not_found', N_('No such draft'))
    return { name: record.draft.name, ...this.model(gridFromDraft(record.draft)) }
  }

  /**
   * The 3D preview of a rough picture in the conversation log: the box stored when it was drawn. Images without a
   * box, such as those the owner uploaded, give a 404.
   */
  private pictureModel(id: string): unknown {
    const blocks = this.deps.pictures?.blocks(id)
    if (blocks === undefined) throw new HttpError(404, 'not_found', N_('This picture has no 3D preview (it may have been cleaned up)'))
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
      if (textures?.readPng) png = textures.readPng()
      else if (textures?.file) png = fs.readFileSync(textures.file)
    } catch {
      /* The file is gone: treat it as absent */
    }
    if (!png) throw new HttpError(404, 'not_found', N_('There are no block textures'))
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'private, max-age=604800, immutable' })
    res.end(png)
  }

  /**
   * The picture of the skin it wears (64×64 PNG), for the panel to draw its face. Fetched from textures.minecraft.net
   * once and kept (skin.ts). An address whose v is the picture's hash may stay in the browser; any other is asked again.
   */
  private async skinPicture(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const skin = this.deps.config.get().bot.skin
    if (!skin) throw new HttpError(404, 'no_skin', N_('It wears the default skin; there is no skin picture'))
    const source = skinPictureSource(skin.value)
    if (!source) throw new HttpError(404, 'not_mojang', N_('Its skin does not point to a picture on textures.minecraft.net, so the brain does not fetch it'))
    const picture = await this.skinPictures.get(source)
    if (!picture.ok) {
      if (picture.reason === 'unreachable') throw new HttpError(503, 'unreachable', N_('Could not fetch the skin picture from Mojang: {{detail}}'), { detail: picture.detail })
      throw new HttpError(502, 'bad_answer', N_('Mojang did not answer with a skin picture: {{detail}}'), { detail: picture.detail })
    }
    const lasting = url.searchParams.get('v') === source.hash
    // Asked without the hash (the squad's faces, which know only the bot): the browser asks each time and is told it still has it
    sendKept(req, res, { type: 'image/png', body: picture.png, cache: lasting ? 'private, max-age=604800, immutable' : 'private, no-cache', tag: source.hash })
  }

  /** One image of the item icon atlas, unchanged. The URL carries a version, so the browser may keep it for good. */
  private iconSheet(res: http.ServerResponse, url: URL): void {
    const png = this.live.iconSheet(Number(url.searchParams.get('n') ?? 0))
    if (!png) throw new HttpError(404, 'not_found', N_('No such item icon sheet'))
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'private, max-age=604800, immutable' })
    res.end(png)
  }

  /** An image it looked at (from the conversation log). */
  private pictureFile(res: http.ServerResponse, url: URL): void {
    const bytes = this.deps.pictures?.get(url.searchParams.get('id') ?? '')
    if (!bytes) throw new HttpError(404, 'not_found', N_('This picture has been cleaned up'))
    res.writeHead(200, { 'Content-Type': pictureMediaType(bytes), 'Content-Length': bytes.length, 'Cache-Control': 'private, max-age=3600' })
    res.end(bytes)
  }

  private draftName(raw: unknown): string {
    if (typeof raw !== 'string' || raw.length === 0) throw new HttpError(400, 'bad_request', N_('The draft name is required'))
    return raw
  }

  private draftDelete(body: Record<string, unknown>): unknown {
    const name = this.draftName(body.name)
    const removed = this.deps.design.drafts.remove(name)
    if (removed) this.deps.log.add({ kind: 'info', text: _('Draft {{name}} was deleted on the panel.', { name }) })
    return { removed, ...(this.draftList() as object) }
  }

  /**
   * The owner looked at it and is satisfied: publishes the draft from the panel as a blueprint in the game (the same
   * thing as it using publish_draft itself).
   */
  private async draftPublish(body: Record<string, unknown>): Promise<unknown> {
    const name = this.draftName(body.name)
    const record = this.deps.design.drafts.get(name)
    if (!record) throw new HttpError(404, 'not_found', N_('No such draft'))
    const file = toSchematic(record.draft)
    if (file.length > SCHEMATIC_MAX_BYTES) throw new HttpError(413, 'too_large', N_('As a schematic this draft is {{size}} MiB; a schematic is at most {{max}} MiB'), { size: (file.length / 1024 / 1024).toFixed(1), max: SCHEMATIC_MAX_BYTES / 1024 / 1024 })
    let saved: Awaited<ReturnType<BridgeApi['blueprintPut']>>
    try {
      saved = await this.deps.bridge.blueprintPut(this.blueprintName(name), file.toString('base64'))
    } catch (e) {
      if (e instanceof BridgeError && e.code === 'bad_request') throw new HttpError(400, 'bad_blueprint', N_('The game side did not accept this schematic: {{message}}'), { message: e.message })
      throw e
    }
    this.blueprintViews.forget(saved.name ?? this.blueprintName(name))
    const vars = { name, blocks: saved.blocks ?? '?' }
    this.deps.log.add({
      kind: 'info',
      text: saved.blocks === 1 ? _('Draft {{name}} was published as a schematic on the panel (1 block).', vars) : _('Draft {{name}} was published as a schematic on the panel ({{blocks}} blocks).', vars),
    })
    return { saved }
  }

  // ── Images: uploaded by the owner for pixel art or as references. The browser has already scaled them down and
  // converted them to PNG ──

  private imageList(): unknown {
    return { images: this.deps.design.images.list(), max: IMAGES_MAX, maxSide: IMAGE_MAX_SIDE, maxBytes: IMAGE_MAX_BYTES }
  }

  private imageUpload(body: Record<string, unknown>): unknown {
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    const data = typeof body.data === 'string' ? body.data : ''
    if (data.length === 0) throw new HttpError(400, 'bad_request', N_('No image content was received'))
    if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new HttpError(400, 'bad_request', N_('The image content must be base64'))
    try {
      const saved = this.deps.design.images.save(name, Buffer.from(data, 'base64'))
      this.deps.log.add({ kind: 'info', text: _('Image {{name}} was uploaded on the panel ({{width}}×{{height}}).', { name: saved.name, width: saved.width, height: saved.height }) })
      return { saved, ...(this.imageList() as object) }
    } catch (e) {
      if (e instanceof DesignStoreError) throw new HttpError(400, 'bad_image', CAUSE_ONLY, undefined, e)
      throw e
    }
  }

  private imageDelete(body: Record<string, unknown>): unknown {
    const name = typeof body.name === 'string' ? body.name : ''
    const removed = this.deps.design.images.remove(name)
    if (removed) this.deps.log.add({ kind: 'info', text: _('Image {{name}} was deleted on the panel.', { name }) })
    return { removed, ...(this.imageList() as object) }
  }

  /** The image itself (for <img> on the page). ImageStore checks the name, which can't leave the image directory. */
  private imageFile(res: http.ServerResponse, url: URL): void {
    const png = this.deps.design.images.png(url.searchParams.get('name') ?? '')
    if (!png) throw new HttpError(404, 'not_found', N_('No such image'))
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length })
    res.end(png)
  }

  // ── Feedback book: feedback it recorded itself while working ──

  /**
   * Filters in the URL: category is one of the five categories, status is new / seen / handled, or open (not handled
   * yet). Unknown values count as absent.
   */
  private feedbackFilter(url: URL): { category?: FeedbackCategory; status?: FeedbackStatus | 'open' } {
    const category = url.searchParams.get('category')
    const status = url.searchParams.get('status')
    const filter: { category?: FeedbackCategory; status?: FeedbackStatus | 'open' } = {}
    if (category !== null && (FEEDBACK_CATEGORIES as readonly string[]).includes(category)) filter.category = category as FeedbackCategory
    if (status === 'new' || status === 'seen' || status === 'handled' || status === 'open') filter.status = status
    return filter
  }

  /** The list: newest first, only with titles and the like; the attached context is in the details. */
  private feedbackList(url: URL): unknown {
    const all = this.deps.feedback.list(this.feedbackFilter(url))
    const shown = all.slice(0, FEEDBACK_LIST_MAX)
    return {
      reports: shown.map((r) => ({ id: r.id, time: r.time, lastTime: r.lastTime, count: r.count, status: r.status, title: r.title, category: r.category })),
      more: all.length - shown.length,
      total: this.deps.feedback.list().length,
      unread: this.deps.feedback.unread(),
    }
  }

  private feedbackGet(id: string): FeedbackReport {
    const report = this.deps.feedback.get(id)
    if (!report) throw new HttpError(404, 'not_found', N_('The feedback book has no such entry'))
    return report
  }

  private feedbackStatus(body: Record<string, unknown>): unknown {
    const status = body.status
    if (typeof body.id !== 'string' || (status !== 'new' && status !== 'seen' && status !== 'handled')) {
      throw new HttpError(400, 'bad_request', N_('id and status (new, seen or handled) are required'))
    }
    const report = this.deps.feedback.setStatus(body.id, status)
    if (!report) throw new HttpError(404, 'not_found', N_('The feedback book has no such entry'))
    this.overviewCache = undefined
    return { report, unread: this.deps.feedback.unread() }
  }

  /**
   * Exports to one JSON file: every entry that matches the filter, with its attached context. The owner hands the
   * whole package to someone else to look at.
   */
  private feedbackExport(res: http.ServerResponse, url: URL): void {
    const filter = this.feedbackFilter(url)
    const reports = this.deps.feedback.list(filter)
    const now = new Date(this.now())
    const pad = (n: number): string => String(n).padStart(2, '0')
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
    const text = `${JSON.stringify({ exportedAt: now.toISOString(), bot: this.deps.config.get().bot.name, filter, count: reports.length, reports }, null, 2)}\n`
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="aiplayer-feedback-${stamp}.json"`,
      'Content-Length': Buffer.byteLength(text),
    })
    res.end(text)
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
      throw new HttpError(400, 'bad_request', N_('The port must be a whole number from 1 to 65535'))
    }
    if (typeof body.tokenFile !== 'string') throw new HttpError(400, 'bad_request', N_('The token file path is required (it can be empty)'))
    const tokenFile = body.tokenFile.trim()
    if (tokenFile.length > 1000 || /[\0\r\n]/.test(tokenFile)) throw new HttpError(400, 'bad_request', N_('The token file path is not valid'))
    this.deps.config.update((c) => {
      c.bridge.port = port
      c.bridge.tokenFile = tokenFile
    })
    this.overviewCache = undefined
    this.deps.log.add({
      kind: 'info',
      text: tokenFile
        ? _('The bridge settings were changed on the panel: port {{port}}, token file {{file}}.', { port, file: tokenFile })
        : _('The bridge settings were changed on the panel: port {{port}}, no token file.', { port }),
    })
    return this.settings()
  }

  /**
   * Changes the panel password: the current one has to be given first. Afterwards all old logins are invalid, and
   * this browser gets a new session to go on with.
   */
  private changePassword(req: http.IncomingMessage, res: http.ServerResponse, body: Record<string, unknown>): void {
    const key = req.socket.remoteAddress ?? 'unknown'
    const now = this.now()
    const wait = this.limiter.retryAfter(key, now)
    if (wait > 0) throw tooManyAttempts(wait)
    const panel = this.deps.config.get().panel
    if (!checkPassword(body.current, panel.password)) {
      this.limiter.fail(key, now)
      throw new HttpError(403, 'wrong_password', N_('The current password is wrong'))
    }
    const next = typeof body.next === 'string' ? body.next : ''
    if (next.length < PASSWORD_MIN_CHARS) throw new HttpError(400, 'bad_request', N_('The new password needs at least {{min}} characters'), { min: PASSWORD_MIN_CHARS })
    if (next.length > 200 || next !== next.trim() || /[\0\r\n]/.test(next)) {
      throw new HttpError(400, 'bad_request', N_('The new password cannot start or end with a space or contain a line break, and is at most 200 characters'))
    }
    const updated = this.deps.config.update((c) => {
      c.panel.password = next
    }).panel
    this.deps.log.add({ kind: 'info', text: _('The panel password was changed on the panel; every other login is now signed out.') })
    res.setHeader('Set-Cookie', sessionCookie(createSessionValue(updated.sessionSecret, updated.password, now), { secure: this.isSecure(req), name: sessionCookieName(req) }))
    this.json(res, 200, { ok: true })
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
    if (typeof body.key !== 'string' || typeof body.text !== 'string') {
      throw new HttpError(400, 'bad_request', N_('key and text are required'))
    }
    try {
      this.deps.memory.set(body.key, body.text, this.now())
    } catch (e) {
      throw new HttpError(400, 'bad_request', N_('Not saved: {{error}}'), undefined, e)
    }
    // Rename: delete the old key after the new one is saved
    if (typeof body.previousKey === 'string' && body.previousKey.trim() !== body.key.trim()) {
      this.deps.memory.delete(body.previousKey)
    }
    return this.memoryList()
  }

  private memoryDelete(body: Record<string, unknown>): unknown {
    if (typeof body.key !== 'string') throw new HttpError(400, 'bad_request', N_('key is required'))
    this.deps.memory.delete(body.key)
    return this.memoryList()
  }
}
