// 网页面板：静态页面（panel/ 构建出的 Next.js 导出，static.ts）+ HTTP API。只用 node:http。
// 鉴权规则：除登录和会话查询外，所有 /api/ 都要会话；所有写操作（非 GET）校验 Origin。
// API key 只写不读：任何接口都不返回完整 key。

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
import { BridgeError } from '../bridge/protocol.ts'
import type { BotStatus } from '../bridge/protocol.ts'
import { DRAFTS_MAX, DRAFT_MAX_SIDE, DesignStoreError, IMAGES_MAX, IMAGE_MAX_BYTES, IMAGE_MAX_SIDE, SCHEMATIC_MAX_BYTES, blockCount, kindKey, materialsOf, storeDraft, toSchematic } from '../design/index.ts'
import type { DesignWorkspace } from '../design/index.ts'
import { listAdapters } from '../llm/index.ts'
import type { ProviderConfig, RemoteModelsResult, TestConnectionResult } from '../llm/index.ts'
import { StructureBook } from '../packdata/index.ts'
import type { GuideBook, TextureAtlas, TooltipTable } from '../packdata/index.ts'
import { PlannerStoreError } from '../planner/store.ts'
import { pictureMediaType } from '../store/pictures.ts'
import type { PlannerWorkspace, PlannerReadSection } from '../planner/workspace.ts'
import { BlockLooks, GridError, gridFromBlocks, gridFromDraft, renderView, sceneOf } from '../render/index.ts'
import type { BlockKind, Scene, VoxelGrid } from '../render/index.ts'
import type { ActivityEntry, ActivityLog } from '../store/activity-log.ts'
import { isAccountName, isValidPlayerName, maskSecret, modelDisplayName, resolveModel, sanitizeModel, sanitizeProvider, spawnParams } from '../store/config.ts'
import type { BotConfig, BotSkin, ConfigStore, ModelConfig, StoredProvider } from '../store/config.ts'
import { FEEDBACK_CATEGORIES } from '../store/feedback.ts'
import type { FeedbackCategory, FeedbackReport, FeedbackStatus, FeedbackStore } from '../store/feedback.ts'
import type { HistoryStore } from '../store/history.ts'
import { MANUAL_BODY_MAX_CHARS, MANUAL_NAME_MAX_CHARS, MANUAL_SUMMARY_MAX_CHARS, ManualError, USER_MANUALS_MAX } from '../store/manuals.ts'
import type { ManualStore } from '../store/manuals.ts'
import type { MemoryStore } from '../store/memory.ts'
import type { Reminder } from '../store/reminders.ts'
import type { Watcher } from '../store/watchers.ts'
import type { UsageStore } from '../store/usage.ts'
import type { ItemIcons } from '../packdata/icons.ts'
import { PanelLive } from './live.ts'
import { SkinPictures, lookUpSkin, skinPictureSource, skinTexture } from './skin.ts'
import type { SkinLookup } from './skin.ts'
import { BlueprintViews, pictureRequest } from './blueprint-view.ts'
import { PanelFiles, contentSecurityPolicy } from './static.ts'
import {
  LoginLimiter,
  sessionCookieName,
  checkPassword,
  createSessionValue,
  originAllowed,
  parseCookies,
  sessionCookie,
  verifySessionValue,
} from './auth.ts'
import type { HelperStatus, MethodsEnv, PanelVars, Reject, TodoPanelAccess } from './data-api.ts'
import type { MethodAccess } from '../tools/methods.ts'
import { CAUSE_ONLY, blueprintRead, guideBooks, guidePage, guideSearch, helperStop, helperView, historyCompact, itemTooltips, logPage, methodsDelete, methodsList, methodsPut, panelStatus, runList, runRecords, todoDelete, todoEdit, todoList } from './data-api.ts'
import type { HistorySize } from './data-api.ts'
import { errorText, isRecord } from '../util.ts'

export interface PanelDeps {
  config: ConfigStore
  memory: MemoryStore
  usage: UsageStore
  log: ActivityLog
  /** 干活线的历史（只有一条线时就是“对话历史”）。 */
  history: HistoryStore
  /** 对话线的历史。没提供时（老的装配、测试）面板只管干活线那一份。 */
  talkHistory?: HistoryStore
  manuals: ManualStore
  /** 它自己出设计用的：图纸草稿和主人传的图片。 */
  design: DesignWorkspace
  /** Read-only access to offline production analyses; these routes cannot start a calculation or body task. */
  planner?: PlannerWorkspace
  /** 意见簿：它自己记下的反馈。 */
  feedback: FeedbackStore
  /** 它看过的图（对话日志里显示），和画那张图用的盒子（三维预览用）。没提供时日志里就没有图。 */
  pictures?: { get(id: string): Buffer | undefined; blocks(id: string): unknown }
  /** 方块贴图的图集（本地资料里的 textures/）。没提供时三维预览按方块颜色画。 */
  textures?: TextureAtlas
  /** 多方块机器怎么搭（本地资料里的 structures.jsonl）。没提供时“多方块结构”一块说明没有这份资料。 */
  structures?: StructureBook
  /** 游戏内指南（本地资料里的 guide.jsonl）。没提供时 /api/guide 说没有这份资料。 */
  guide?: GuideBook
  /** 基地的做法（store/methods.ts），和查对一条记录用的本地资料。 */
  methods?: MethodAccess
  methodsEnv?(): MethodsEnv
  /** 工作清单（store/todo.ts）：两条线和主人共用的那一份。没提供时 /api/todo 说没有。 */
  todo?: TodoPanelAccess
  /** 物品的提示文字（本地资料里的 tooltips.jsonl）。没提供时 /api/items/tooltips 说没有这份资料。 */
  tooltips?: TooltipTable
  /** 物品图标的图集（本地资料里的 icons/）。false：没有；不给：面板自己到配置的 packdata 目录里找一次。没有时物品栏用替代的画法。 */
  icons?: ItemIcons | false
  bridge: BridgeApi
  bridgeStatus(): BridgeStatus
  /** 它是自动下线的话让它上来（agent/presence.ts）；不是的话什么都不做。 */
  comeBack?(reason: string): Promise<void>
  agent: {
    handleEvent(ev: AgentEvent): void
    /** 干活线的状态（例程、盯着的任务在它那里）。 */
    status(): AgentStatus
    /** 一条线的状态。 */
    statusOf?(line: LineName): AgentStatus
    /** 一条线的模型和这一轮现在的样子（GET /api/status 用）。 */
    state?(line: LineName): AgentState
    /** 两条线之间留着的事：干活线在等的回答、它最近一次送来的话。 */
    linkState?(): LinkState
    /** 总停止：取消身体的全部任务、停掉例程、打断干活线正在想的那一步。 */
    stopWork?(reason: string, by: 'panel'): Promise<StopResult>
    /** 执行一个会取消任务的请求；期间和之后收到的对应“任务被取消”不叫醒模型。 */
    ownCancel<T extends { ids?: string[]; replaced?: string[] }>(fn: () => Promise<T>): Promise<T>
    /** 停掉正在跑的例程；没有在跑的返回 false。 */
    stopRoutine?(): boolean
    /** 一条线下一次调模型时上下文大概多大（token）：和它的压缩阈值比的那个数。没提供时按历史的字符数估。 */
    contextTokens?(line: LineName): number
    /** 现在就把一条线的历史写成交接记录（dryRun：只写不存）。 */
    compactNow?(line: LineName, opts: { dryRun?: boolean }): Promise<CompactNowResult>
    /** 对话线派出去的子思维：在想的和最近结束的（不带过程）。 */
    helperOverview?(limit?: number): HelperOverview
    /** 一个子思维的完整记录。 */
    helperView?(id: string): HelperRecord | undefined
    /** 停掉一个在想的子思维；不在想的返回 false。 */
    stopHelper?(id: string): boolean
  }
  reminders: { list(): Reminder[]; remove(id: string): boolean }
  watchers?: { list(): Watcher[]; remove(id: string): boolean }
  /** 它写的程序（例程、run_program）每次运行的明细。没提供时 /api/runs 是空的。 */
  runs?: RunLogStore
  testConnection(config: ProviderConfig): Promise<TestConnectionResult>
  /** 问一家接口它有哪些模型（config.model 用不上）。 */
  listModels(config: ProviderConfig): Promise<RemoteModelsResult>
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
/** 图纸文件的上限，协议定的（blueprint.put 最大 2 MiB）。 */
export const BLUEPRINT_MAX_BYTES = 2 * 1024 * 1024
/** 上传图纸的请求体：文件的 base64（长 4/3）加上名字和 JSON 的壳。只有这一个接口放宽到这么大。 */
const BLUEPRINT_BODY_MAX_BYTES = Math.ceil(BLUEPRINT_MAX_BYTES / 3) * 4 + 4096
const BLUEPRINT_NAME_MAX_CHARS = 80
const COMMAND_MAX_CHARS = 2000
const MODELS_PER_PROVIDER_MAX = 40
/** 意见簿的列表一次最多给这么多条（新的在前）；更早的在导出的文件里。 */
const FEEDBACK_LIST_MAX = 300
const PASSWORD_MIN_CHARS = 8

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': contentSecurityPolicy(),
}

/** 给人看的错误：带 HTTP 状态码，消息直接显示在面板上。 */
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

/** data-api.ts 里的接口出错时用它回。 */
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

/** 面板能看到的服务商配置：没有 apiKey，只有掩码和“已设置”标记；敏感的自定义请求头同样打码。它下面的模型原样给。 */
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
 * 把面板提交的内容和已保存的配置合成一份完整的服务商配置。
 * - apiKey 留空 = 不修改；
 * - 打过码的请求头原样交回来 = 不修改；
 * - 服务地址换了主机却没重填 key：拒绝。否则谁登上面板都能把地址指到自己的机器上把 key 套走；
 * - 没带 models 的：已有的服务商，下面的模型原样留着（模型有自己的接口来增删改）；新建的可以用 model 顺手带上第一个模型。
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

/** 草稿的图画好了留着：同一张草稿换着角度看，不用每次重画。存着这么多张。 */
const DRAFT_PICTURES_CACHED = 48

export class PanelServer {
  private readonly deps: PanelDeps
  private readonly panelFiles: PanelFiles
  private readonly limiter = new LoginLimiter()
  private readonly server: http.Server
  private readonly streams = new Set<http.ServerResponse>()
  /** 画好的草稿图：键是“草稿名、存盘时间、怎么看、多大”。 */
  private readonly draftPictures = new Map<string, Buffer>()
  private looks: { table: object; looks: BlockLooks } | undefined
  private unsubscribeLog: (() => void) | undefined
  private heartbeat: NodeJS.Timeout | undefined
  private overviewCache: { at: number; data: unknown } | undefined
  /** “现在”页的数据：身上的东西、开着的界面、附近的人、脚下的俯视图（live.ts）。 */
  private readonly live: PanelLive
  /** 实时日志推过的最大的条目 id（比它小的再推来，是同一条的新样子）。 */
  private lastBroadcastId = 0
  /** 服务器上的图纸长什么样（“图纸”页的“查看”）：读到的格子和画好的图留一会儿（blueprint-view.ts）。 */
  private readonly blueprintViews: BlueprintViews
  private readonly skinPictures: SkinPictures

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
        resolve({ host, port: typeof addr === 'object' && addr ? addr.port : port })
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

  // ── 请求入口 ──

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v)
    try {
      const url = new URL(req.url ?? '/', 'http://panel.local')
      if (url.pathname.startsWith('/api/')) {
        res.setHeader('Cache-Control', 'no-store')
        await this.handleApi(req, res, url)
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
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-cache' })
      res.end(req.method === 'HEAD' ? undefined : body)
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
    res.writeHead(200, {
      'Content-Type': found.type,
      'Content-Length': body.length,
      'Cache-Control': found.immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      ...(found.policy ? { 'Content-Security-Policy': found.policy } : {}),
    })
    res.end(req.method === 'HEAD' ? undefined : body)
  }

  private hasSession(req: http.IncomingMessage): boolean {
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

  private productionPlanner(): PlannerWorkspace {
    if (!this.deps.planner) throw new HttpError(503, 'unavailable', N_('This brain has no production planner'))
    return this.deps.planner
  }

  private async handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? 'GET'
    const route = url.pathname.slice('/api'.length)
    const isWrite = method !== 'GET' && method !== 'HEAD'
    if (isWrite && !originAllowed(req)) {
      throw new HttpError(403, 'bad_origin', N_('Writes must come from the panel page itself (the Origin does not match)'))
    }

    // 不需要会话的两个接口。服务器的名字没登录也给：登录页上就分得清是哪个服务器的面板（规矩不给）
    if (route === '/session' && method === 'GET') {
      const server = this.deps.config.get().bot.environment?.name ?? ''
      this.json(res, 200, { authenticated: this.hasSession(req), ...(server ? { server } : {}) })
      return
    }
    if (route === '/login' && method === 'POST') {
      await this.login(req, res)
      return
    }

    if (!this.hasSession(req)) throw new HttpError(401, 'unauthorized', N_('Log in first'))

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
      // 地址里带着版本号（内容变了号就变），可以放心缓存一会儿；列表里的小图不带，留得短一些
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
      await this.skinPicture(res, url)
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

    // 到这里会话和 Origin 都已经验过了，才开始读请求体；上传图纸的请求体比别的接口大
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

  // ── 实时日志（SSE） ──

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
    // 原地改过的条目（model_call、run）再推一次时不带 SSE 的 id 行：浏览器断线重连用的 Last-Event-ID 还是最新那条的，
    // 不会因为收到一条旧 id 的更新就把后面的全部重发一遍。条目自己的 id 在 data 里。
    const update = entry.id <= this.lastBroadcastId
    if (!update) this.lastBroadcastId = entry.id
    const frame = update ? `data: ${JSON.stringify(entry)}\n\n` : this.frame(entry)
    for (const res of this.streams) res.write(frame)
  }

  // ── 路由 ──

  /** `t` is the request's language, for what an answer says besides its errors. */
  private async dispatch(method: string, route: string, body: Record<string, unknown>, url: URL, t: Translate): Promise<unknown> {
    const key = `${method} ${route}`
    switch (key) {
      case 'GET /overview':
        return this.overview()
      case 'GET /live':
        return this.live.live(t)
      case 'GET /minimap':
        return this.live.minimap(url.searchParams.get('radius'), t)
      case 'GET /items/names':
        return this.live.itemNames(url.searchParams.get('q') ?? '')
      case 'GET /items/tooltips':
        return itemTooltips(this.deps.tooltips, url.searchParams)
      // 下面五个是面板要的数据（形状见 docs/BRAIN_SPEC.md 的“面板的数据接口”），实现在 data-api.ts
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
            environment: () => this.deps.config.get().bot.environment,
            ...(this.deps.agent.helperOverview ? { helpers: () => this.helperStatus(8)! } : {}),
          },
          this.now(),
          t,
        )
      // 对话线派出去的子思维：列表（不带过程）、一个的完整过程、停掉一个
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
        // 例程：它写的程序在后台一步步调工具。停掉以后它正在做的任务也取消，模型会被叫醒看结果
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
        // 两条线各有一份历史：line 说清哪一份，不带就是两份都清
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

  // ── 概览 ──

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
      // 干活线的状态（原来唯一的那个）；对话线的在 talk
      agent: this.deps.agent.status(),
      talk: this.deps.agent.statusOf?.('talk') ?? null,
      // 两条线各用哪个服务商的哪个模型（provider 是干活线的，留着给还没改的界面）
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
      // 能切过去的全部模型（页头那个切换用）
      models: cfg.providers.flatMap((p) => p.models.map((m) => ({ providerId: p.id, providerLabel: p.label, modelId: m.id, label: modelDisplayName(m) }))),
      usage: { today: this.deps.usage.today(now), dailyTokenLimit: cfg.bot.limits.dailyTokenLimit },
      // 意见簿里主人还没看过的条数：导航上的那个数字
      feedback: { unread: this.deps.feedback.unread() },
      reminders: this.deps.reminders.list(),
      watchers: this.deps.watchers?.list() ?? [],
      history: { turns: h.turns.length, hasSummary: h.summary.length > 0, estimatedTokens: this.deps.agent.contextTokens?.('work') ?? historyTokens(h.summary, h.turns) },
      histories: { talk: this.historySize('talk') ?? null, work: this.historySize('work') ?? null },
    }
    this.overviewCache = { at: now, data }
    return data
  }

  /** 子思维：在想的和最近结束的，和它们用的模型（主人单独选的，或者对话线的）。没有子思维的大脑是 undefined。 */
  private helperStatus(limit: number): HelperStatus | undefined {
    const overview = this.deps.agent.helperOverview?.(limit)
    if (!overview) return undefined
    const own = this.deps.config.helperSelection()
    const picked = own ?? this.deps.config.lineSelection('talk')
    return { ...overview, model: picked ? { provider: picked.provider.label, model: picked.model.name, providerId: picked.provider.id, modelId: picked.model.id, own: own !== undefined } : null }
  }

  /** 一条线的历史有多长、离压缩还有多远。 */
  private historySize(line: LineName): HistorySize | undefined {
    const store = line === 'talk' ? this.deps.talkHistory : this.deps.history
    if (!store) return undefined
    const h = store.get()
    const limits = this.deps.config.get().bot.limits
    return {
      turns: h.turns.length,
      hasSummary: h.summary.length > 0,
      // 和阈值比的那个数：这条线下一次调模型时上下文大概多大（见 agent 的 contextTokens）
      estimatedTokens: this.deps.agent.contextTokens?.(line) ?? historyTokens(h.summary, h.turns),
      threshold: line === 'talk' ? limits.talkHistoryTokenThreshold : limits.historyTokenThreshold,
      ...(h.summaryOf ? { summaryOf: h.summaryOf } : {}),
    }
  }

  /** 总停止（和对话线的 stop_work 是同一件事，另外连在想的子思维一起停）：取消身体的全部任务、停掉例程、打断干活线正在想的那一步。 */
  private async stopWork(body: Record<string, unknown>): Promise<unknown> {
    if (!this.deps.agent.stopWork) throw new HttpError(501, 'not_supported', N_('This brain cannot stop everything'))
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 300) : ''
    const res = await this.deps.agent.stopWork(reason, 'panel')
    this.overviewCache = undefined
    return { ok: res.error === undefined, turn: res.turn !== undefined, routine: res.routine ?? null, tasks: res.tasks.length, dropped: res.dropped, helpers: res.helpers.length, ...(res.error !== undefined ? { error: res.error } : {}) }
  }

  // ── 对话 ──

  private async command(body: Record<string, unknown>): Promise<unknown> {
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (text.length === 0) throw new HttpError(400, 'bad_request', N_('The instruction cannot be empty'))
    if (text.length > COMMAND_MAX_CHARS) throw new HttpError(400, 'bad_request', N_('The instruction is too long (at most {{max}} characters)'), { max: COMMAND_MAX_CHARS })
    // 它是自动下线的话先让它上来，指令照常交给它
    await this.deps.comeBack?.(_('The owner sent an instruction from the panel'))
    this.deps.agent.handleEvent({ type: 'panel_command', time: this.now(), text })
    return { ok: true }
  }

  // ── 模型：服务商（接口地址、类型、key）和它下面的模型分开管 ──

  /** The providers, and the adapters with their labels and option descriptions in the request's language. */
  private providers(t: Translate): unknown {
    const cfg = this.deps.config.get()
    return {
      providers: cfg.providers.map(maskProvider),
      // 干活线用的（只有一条线时“当前用的”就是它）；两条线各用哪个在 lines 里
      activeProviderId: cfg.activeProviderId,
      activeModelId: cfg.activeModelId,
      // 子思维的：主人没给它单独选时两个 id 是空的、followsTalk 是 true（用对话线的）
      lines: {
        talk: { providerId: cfg.talkProviderId, modelId: cfg.talkModelId },
        work: { providerId: cfg.activeProviderId, modelId: cfg.activeModelId },
        helper: { providerId: cfg.helperProviderId, modelId: cfg.helperModelId, followsTalk: cfg.helperProviderId === '' },
      },
      adapters: listAdapters().map((a) => ({
        ...a,
        label: t(a.label),
        ...(a.extraBodyHint ? { extraBodyHint: t(a.extraBodyHint) } : {}),
        options: a.options.map((o) => ({ ...o, description: t(o.description) })),
      })),
    }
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

  /** 新建服务商。可以用 model（和输出上限这些）顺手带上它的第一个模型。 */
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

  /** 改用这个服务商（用它下面的第一个模型）。要指定模型用 useModel。 */
  private activateProvider(id: string, t: Translate): unknown {
    const provider = this.findProvider(id)
    return this.switchTo(t, provider, provider.models[0])
  }

  /**
   * 页头和“模型”页的切换：哪条线改用哪个服务商的哪个模型。line 是 talk 或 work；不带就是两条线一起换。
   * 那条线的下一轮起生效，不用重启。
   */
  private useModel(body: Record<string, unknown>, t: Translate): unknown {
    if (body.line === 'helper') return this.useHelperModel(body, t)
    if (typeof body.providerId !== 'string' || typeof body.modelId !== 'string') throw new HttpError(400, 'bad_request', N_('providerId and modelId are required'))
    if (body.line !== undefined && body.line !== 'talk' && body.line !== 'work') throw new HttpError(400, 'bad_request', N_('line can only be talk, work or helper'))
    const provider = this.findProvider(body.providerId)
    return this.switchTo(t, provider, this.findModel(provider, body.modelId), body.line)
  }

  /**
   * 子思维用哪个模型：{ line: 'helper', providerId, modelId }；providerId 给空字符串就是不单独选、用对话线的（对话线换了它跟着换）。
   * 下一个派出去的起生效，在想的照旧用它开始时的。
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

  /** 面板提交的模型设置 → 一个合法的模型配置。 */
  private modelFrom(body: Record<string, unknown>, provider: StoredProvider, id: string): ModelConfig {
    try {
      // 模型名可以叫 name，也可以叫 model（和测试连接、旧接口的写法一致）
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

  /** 删掉正在用的那个模型时，改用这个服务商下面剩下的第一个；一个都不剩就是“没配模型”，不会自己跳到别的服务商去。 */
  private deleteModel(providerId: string, modelId: string, t: Translate): unknown {
    const provider = this.findProvider(providerId)
    this.findModel(provider, modelId)
    this.saveModels(provider, provider.models.filter((m) => m.id !== modelId))
    return this.providers(t)
  }

  /**
   * 测试连接、拉模型列表时用哪个服务商：带了 baseUrl 的是表单里正在填的草稿（key 留空且带了 id 时用已保存的 key）；
   * 只带 id 的就是已经保存的那一个。
   */
  private providerFor(body: Record<string, unknown>): StoredProvider {
    const id = typeof body.id === 'string' ? body.id : ''
    const existing = id.length > 0 ? this.deps.config.get().providers.find((p) => p.id === id) : undefined
    if (existing && body.baseUrl === undefined) return existing
    return mergeProvider({ ...body, models: [] }, existing, existing?.id ?? 'draft')
  }

  /** 测试连接：可以测还没保存的草稿。测哪个模型：modelId 指已保存的一个，否则就是请求里带的模型名和设置。 */
  private async testProvider(body: Record<string, unknown>): Promise<unknown> {
    const provider = this.providerFor(body)
    const model = typeof body.modelId === 'string' ? this.findModel(provider, body.modelId) : this.modelFrom(body, provider, 'draft')
    return this.deps.testConnection(resolveModel(provider, model))
  }

  /** 问接口它有哪些模型，给填模型名时挑。拉不到（接口没有这个功能、key 不对、网络不通）不是错误：结果里说明原因，照样可以手填。 */
  private async remoteModels(body: Record<string, unknown>): Promise<unknown> {
    const provider = this.providerFor(body)
    return this.deps.listModels({ ...resolveModel(provider, { id: 'draft', name: '', label: '' }) })
  }

  // ── AI 玩家 ──

  private botInfo(): unknown {
    const bot = this.deps.config.get().bot
    return { bot, defaultPersona: defaultPersona() }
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
    if (body.language !== undefined && !isLanguage(body.language)) {
      throw new HttpError(400, 'bad_request', N_('language must be one of: {{languages}}'), { languages: LANGUAGES })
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
        // 和默认的一模一样就存成空，以后默认提示词更新了能跟着变
        // The default persona in any language counts as the default: it then follows the bot's language.
        const submitted = body.systemPrompt.trim()
        c.bot.systemPrompt = LANGUAGES.some((lang) => submitted === defaultPersona(lang).trim()) ? '' : body.systemPrompt
      }
      if (isRecord(body.wake)) Object.assign(c.bot.wake, body.wake)
      if (isRecord(body.limits)) Object.assign(c.bot.limits, body.limits)
      if (isRecord(body.presence)) Object.assign(c.bot.presence, body.presence)
      if (isRecord(body.environment)) Object.assign(c.bot.environment, body.environment)
      if (isLanguage(body.language)) c.bot.language = body.language
    })
    if (game) this.overviewCache = undefined
    return { bot: next.bot, defaultPersona: defaultPersona(), ...(game ? { game } : {}) }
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
    // 主人手动点的上线：不再算“自动下线中”
    this.deps.config.update((c) => {
      c.bot.wantOnline = true
      c.bot.awayIdle = false
    })
    // 已经在线时身体会拒绝再 spawn（bad_request: bot is already online），所以先看一眼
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
    // 主人手动点的下线：一直不上来，直到他手动上线。“自动下线中”跟着就没了（它只在主人要它在线时才算数，见 config 的 awayIdle）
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
    // 主人自己在面板上取消的，不用为这个再叫醒模型
    const name = this.deps.config.get().bot.name
    const res = await this.deps.agent.ownCancel(() => this.deps.bridge.taskCancel(name, id))
    this.overviewCache = undefined
    this.deps.log.add({ kind: 'info', text: id ? _('Task {{id}} was canceled on the panel.', { id }) : _('The current task and the queue were canceled on the panel.') })
    return { canceled: res.canceled ?? 0 }
  }

  // ── 手册：默认的随代码发布，主人写的（和改过的）在数据目录里 ──

  private manualList(): unknown {
    const defaults = new Map(this.deps.manuals.defaults().map((m) => [m.name, m]))
    return {
      manuals: this.deps.manuals.list().map((m) => {
        // 主人改过的默认手册：把默认的原文也带上，面板上可以对照、可以恢复
        const original = m.overridesDefault ? defaults.get(m.name) : undefined
        return original ? { ...m, default: { summary: original.summary, body: original.body } } : m
      }),
      limits: { nameMaxChars: MANUAL_NAME_MAX_CHARS, summaryMaxChars: MANUAL_SUMMARY_MAX_CHARS, bodyMaxChars: MANUAL_BODY_MAX_CHARS, maxUserManuals: USER_MANUALS_MAX },
    }
  }

  /** 新建或改写一本主人的手册。名字和默认手册一样就是盖住那本默认的。名字的校验在 ManualStore 里（出不了手册目录）。 */
  private manualSave(body: Record<string, unknown>): unknown {
    if (typeof body.name !== 'string' || typeof body.summary !== 'string' || typeof body.body !== 'string') {
      throw new HttpError(400, 'bad_request', N_('name, summary and body are required'))
    }
    const previous = typeof body.previousName === 'string' ? body.previousName.trim() : ''
    try {
      const saved = this.deps.manuals.save({ name: body.name, summary: body.summary, body: body.body })
      // 改名：新名字存好后删掉旧的那本（旧的是默认手册的话删不到，默认的还在）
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

  /** 删掉主人的那本。它盖着一本默认手册时，这就是“恢复默认”。默认手册本身删不掉。 */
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

  // ── 图纸：身体上的 .schematic 文件，这里只是转手 ──

  private async blueprints(): Promise<unknown> {
    const res = await this.deps.bridge.blueprintList()
    return { blueprints: res.blueprints ?? [], folder: res.folder ?? '', maxBytes: BLUEPRINT_MAX_BYTES }
  }

  /** 图纸名就是身体那边的文件名（不带后缀）。身体自己也会查；这里先把带路径的挡掉，不让它出这个进程。 */
  private blueprintName(raw: unknown): string {
    const name = typeof raw === 'string' ? raw.trim().replace(/\.schematic$/i, '') : ''
    if (name.length === 0) throw new HttpError(400, 'bad_request', N_('The schematic name is required'))
    if (name.length > BLUEPRINT_NAME_MAX_CHARS || name.startsWith('.') || name.includes('..') || /[/\\:*?"<>|\u0000-\u001f]/.test(name)) {
      throw new HttpError(400, 'bad_request', N_('A schematic name cannot contain a path or any of / \\ : * ? " < > |, cannot start with ., and is at most {{max}} characters'), { max: BLUEPRINT_NAME_MAX_CHARS })
    }
    return name
  }

  /** 浏览器把文件读成 base64 交上来，原样转给身体的 blueprint.put（同名覆盖）。文件是不是能用的图纸由身体判断。 */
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
      // 不是能用的图纸：身体会说明原因，原话给人看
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

  // ── 草稿：它自己写程序设计出来的建筑，存在大脑这边，还没发到游戏里 ──

  private draftList(): unknown {
    return { drafts: this.deps.design.drafts.list(), max: DRAFTS_MAX }
  }

  /** 一张草稿的全部内容，给面板画预览：每种方块的颜色和数量，格子是“下标, 连续几格”的序列（顺序同 .schematic）。 */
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
        // 颜色和图上的一致。颜色表里没有的方块给的是由名字定的颜色：看得出是不同的方块，但不是它真实的颜色
        return { key, name: design.nameOf(kind) ?? null, count: counts.get(key) ?? 0, color: look.top, colorKnown: look.source !== 'hash' }
      }),
      runs: storeDraft(draft).runs,
      program: record.program ?? null,
    }
  }

  /** 方块在简图上长什么样：和它（模型）看到的图用同一张表。颜色表换了（重新加载资料）就重建。 */
  private blockLooks(): BlockLooks {
    const table = this.deps.design.colors()
    if (this.looks?.table !== table) this.looks = { table, looks: new BlockLooks(table) }
    return this.looks.looks
  }

  /**
   * 草稿的图（PNG）：和它用 view_draft 要到的是同一种图。
   * view：iso（默认）/ top / side / layer；from：iso 是四个角之一，side 是四边之一；layer：第几层；
   * size：最长边（64–1024）；plain=1 只要画面，不带说明和图例（列表里的小图）。
   */
  private draftPicture(res: http.ServerResponse, url: URL): void {
    const q = url.searchParams
    const record = this.deps.design.drafts.get(q.get('name') ?? '')
    if (!record) throw new HttpError(404, 'not_found', N_('No such draft'))
    const { draft } = record
    // 怎么看：和图纸的图同一套读法（blueprint-view.ts），草稿的层是 0 到高 - 1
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
      // 存满了丢最早放进去的
      if (this.draftPictures.size > DRAFT_PICTURES_CACHED) this.draftPictures.delete(this.draftPictures.keys().next().value!)
    }
    // 草稿重新存过以后地址里的时间会变（面板带着 savedAt），所以同一个地址的图可以放心缓存一会儿
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'private, max-age=60' })
    res.end(png)
  }

  /** 三维预览要的数据：盒子里每一格是什么，每种方块怎么画（贴图在图集第几格，或者什么颜色）。nameOf 不给就用本地资料里的名字。 */
  private model(grid: VoxelGrid, nameOf?: (kind: BlockKind) => string | undefined): Scene {
    const textures = this.deps.textures
    return sceneOf(grid, this.blockLooks(), {
      nameOf: nameOf ?? ((kind) => this.deps.design.nameOf(kind)),
      ...(textures ? { textures, atlasUrl: `/api/textures/atlas.png?v=${encodeURIComponent(textures.version)}` } : {}),
    })
  }

  /** 多方块机器的名单（按名字搜）。 */
  private structureList(query: string): unknown {
    const book = this.deps.structures
    if (!book) return { available: false, total: 0, machines: [] }
    const hits = query.trim().length > 0 ? book.search(query) : book.machines
    return { available: true, total: hits.length, machines: hits.slice(0, 60).map((m) => ({ id: m.id, meta: m.meta, name: m.name, tiers: StructureBook.tiersOf(m) })) }
  }

  /** 一台多方块机器某个等级的结构：材料清单、说明文字，和三维预览要的数据（和草稿的预览同一种）。 */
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

  /** 对话日志里一张简图的三维预览：画那张图时存下的盒子。主人传的图片这类没有盒子的是 404。 */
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

  /** 贴图图集那张图，原样给。地址里带着版本，所以可以让浏览器一直留着。 */
  private textureAtlas(res: http.ServerResponse): void {
    const textures = this.deps.textures
    let png: Buffer | undefined
    try {
      if (textures?.readPng) png = textures.readPng()
      else if (textures?.file) png = fs.readFileSync(textures.file)
    } catch {
      /* 文件没了：当没有 */
    }
    if (!png) throw new HttpError(404, 'not_found', N_('There are no block textures'))
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'private, max-age=604800, immutable' })
    res.end(png)
  }

  /**
   * The picture of the skin it wears (64×64 PNG), for the panel to draw its face. Fetched from textures.minecraft.net
   * once and kept (skin.ts). An address whose v is the picture's hash may stay in the browser; any other is asked again.
   */
  private async skinPicture(res: http.ServerResponse, url: URL): Promise<void> {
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
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': picture.png.length, 'Cache-Control': lasting ? 'private, max-age=604800, immutable' : 'private, no-cache' })
    res.end(picture.png)
  }

  /** 物品图标图集的一张图，原样给。地址里带着版本，所以可以让浏览器一直留着。 */
  private iconSheet(res: http.ServerResponse, url: URL): void {
    const png = this.live.iconSheet(Number(url.searchParams.get('n') ?? 0))
    if (!png) throw new HttpError(404, 'not_found', N_('No such item icon sheet'))
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'private, max-age=604800, immutable' })
    res.end(png)
  }

  /** 它看过的一张图（对话日志里的）。 */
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

  /** 主人看过觉得行，直接在面板上把草稿发成游戏里的图纸（和它自己用 publish_draft 是一回事）。 */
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

  // ── 图片：主人传给它做像素画、当参考的。浏览器已经缩小并转成了 PNG ──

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

  /** 图片本身（给页面上的 <img> 用）。名字由 ImageStore 校验，出不了图片目录。 */
  private imageFile(res: http.ServerResponse, url: URL): void {
    const png = this.deps.design.images.png(url.searchParams.get('name') ?? '')
    if (!png) throw new HttpError(404, 'not_found', N_('No such image'))
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length })
    res.end(png)
  }

  // ── 意见簿：它干活时自己记下的反馈 ──

  /** 地址里的筛选条件：category 是五个类别之一，status 是 new / seen / handled，或者 open（还没处理的）。不认识的当没给。 */
  private feedbackFilter(url: URL): { category?: FeedbackCategory; status?: FeedbackStatus | 'open' } {
    const category = url.searchParams.get('category')
    const status = url.searchParams.get('status')
    const filter: { category?: FeedbackCategory; status?: FeedbackStatus | 'open' } = {}
    if (category !== null && (FEEDBACK_CATEGORIES as readonly string[]).includes(category)) filter.category = category as FeedbackCategory
    if (status === 'new' || status === 'seen' || status === 'handled' || status === 'open') filter.status = status
    return filter
  }

  /** 列表：新的在前，只带标题这些；附带的现场在详情里。 */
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

  /** 导出成一个 JSON 文件：筛出来的每一条，连同附带的现场。主人整包拿去给人看。 */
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

  // ── 设置：bridge 的端口和口令文件、面板口令 ──

  private settings(): unknown {
    const cfg = this.deps.config.get()
    const effective = this.deps.config.bridgeSettings()
    return {
      // 存在 config.json 里的值（面板上改的就是这些）
      bridge: { port: cfg.bridge.port, tokenFile: cfg.bridge.tokenFile },
      // 实际在用的值（环境变量优先）
      effective: {
        host: effective.host,
        port: effective.port,
        tokenFile: effective.tokenFile,
        // 口令本身只说有没有，不显示
        tokenInline: effective.token.length > 0,
        configured: effective.token.length > 0 || effective.tokenFile.length > 0,
      },
      overridden: this.deps.config.overridden(),
      status: this.deps.bridgeStatus(),
    }
  }

  /**
   * 只开放端口和口令文件路径。bridge 的主机不在面板上改：
   * 主机固定是本机时，就算有人把口令文件路径指向别的文件，内容也只会发给本机的端口。
   */
  private updateBridge(body: Record<string, unknown>): unknown {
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

  /** 改面板口令：要先给出当前口令。改完旧的登录全部失效，这个浏览器换一个新的会话接着用。 */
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

  // ── 记忆 ──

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
    // 改名：新键存好后删掉旧键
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
