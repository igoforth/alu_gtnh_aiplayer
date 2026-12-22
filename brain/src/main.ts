// 组装并启动大脑服务。
//   node src/main.ts
// 环境变量：AIPLAYER_DATA_DIR、AIPLAYER_PANEL_HOST、AIPLAYER_PANEL_PORT、
//          AIPLAYER_BRIDGE_HOST、AIPLAYER_BRIDGE_PORT、AIPLAYER_BRIDGE_TOKEN、AIPLAYER_BRIDGE_TOKEN_FILE、AIPLAYER_PACKDATA
// i18n-domain: agent (its text goes to the activity log, which the model reads back)

import { useBotLanguage } from './i18n/index.ts'
import { _ } from './i18n/agent.ts'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { AgentSettings, PersistedAgentState } from './agent/agent.ts'
import type { AgentEvent } from './agent/events.ts'
import { Lines } from './agent/lines.ts'
import { Presence } from './agent/presence.ts'
import type { LinkState } from './agent/lines.ts'
import { WatcherScheduler, watcherEvent } from './agent/watchers.ts'
import { BridgeApi } from './bridge/api.ts'
import { BridgeClient } from './bridge/client.ts'
import { BridgeError } from './bridge/protocol.ts'
import { readBridgeToken } from './bridge/token.ts'
import type { ResumeState } from './bridge/client.ts'
import { DesignWorkspace } from './design/index.ts'
import { createClient, listRemoteModels, testConnection } from './llm/index.ts'
import type { LlmClient } from './llm/index.ts'
import { loadItemIcons } from './packdata/icons.ts'
import { loadPackData } from './packdata/index.ts'
import { useLocalNames } from './tools/format.ts'
import { PanelServer } from './panel/server.ts'
import { SkinPictures } from './panel/skin.ts'
import { PanelFiles } from './panel/static.ts'
import { PlannerEngine } from './planner/engine.ts'
import { PlannerWorkspace } from './planner/workspace.ts'
import { FirstPersonRenderer } from './vision/renderer.ts'
import { ActivityLog } from './store/activity-log.ts'
import { ChatLog } from './store/chat-log.ts'
import { RunLogStore } from './agent/run-log.ts'
import { ConfigStore, modelDisplayName, overridesFromEnv, spawnParams } from './store/config.ts'
import { FeedbackStore } from './store/feedback.ts'
import { HelperStore } from './store/helpers.ts'
import { MethodStore } from './store/methods.ts'
import { SquadStore } from './store/squad.ts'
import { TodoStore } from './store/todo.ts'
import { PictureStore } from './store/pictures.ts'
import type { BrainConfig } from './store/config.ts'
import { ensureDir } from './store/files.ts'
import { HistoryStore, TurnIds } from './store/history.ts'
import { JsonFile } from './store/json-file.ts'
import { ManualStore } from './store/manuals.ts'
import { MemoryStore } from './store/memory.ts'
import { WatcherStore } from './store/watchers.ts'
import { UsageStore } from './store/usage.ts'
import type { LineName } from './tools/index.ts'
import { errorText, isRecord, stringsOf } from './util.ts'

const VERSION = '0.1.0'
/** 隔多久看一次该不该自动下线。 */
const PRESENCE_TICK_MS = 1000
const BRAIN_ROOT = path.resolve(import.meta.dirname, '..')

function info(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`)
}

/** 一条线的设置：名字、主人这些两条线一样；每轮步数上限和历史压缩阈值各是各的。 */
function toAgentSettings(c: BrainConfig, line: LineName): AgentSettings {
  return {
    botName: c.bot.name,
    aliases: c.bot.aliases,
    owners: c.bot.owners,
    persona: c.bot.systemPrompt,
    environment: c.bot.environment,
    lineSteps: { talk: c.bot.limits.talkMaxSteps, work: c.bot.limits.maxSteps },
    wakeMode: c.bot.wake.mode,
    conversationWindowSec: c.bot.wake.conversationWindowSec,
    maxSteps: line === 'talk' ? c.bot.limits.talkMaxSteps : c.bot.limits.maxSteps,
    dailyTokenLimit: c.bot.limits.dailyTokenLimit,
    historyTokenThreshold: line === 'talk' ? c.bot.limits.talkHistoryTokenThreshold : c.bot.limits.historyTokenThreshold,
    backgroundCompaction: c.bot.limits.backgroundCompaction,
    toolResultMaxChars: c.bot.limits.toolResultMaxChars,
    routineMinutes: c.bot.limits.routineMinutes,
    routineMaxMinutes: c.bot.limits.routineMaxMinutes,
  }
}

function parseResume(raw: unknown): ResumeState | undefined {
  if (isRecord(raw) && typeof raw.serverEpoch === 'string' && typeof raw.lastSeq === 'number') {
    return { serverEpoch: raw.serverEpoch, lastSeq: raw.lastSeq }
  }
  return undefined
}

function parseAgentState(raw: unknown): PersistedAgentState {
  if (!isRecord(raw)) return { tracked: [], endedSeen: [], queue: [] }
  const queue = Array.isArray(raw.queue)
    ? raw.queue.filter((e): e is AgentEvent => isRecord(e) && typeof e.type === 'string' && typeof e.time === 'number')
    : []
  return {
    tracked: stringsOf(raw.tracked),
    endedSeen: stringsOf(raw.endedSeen),
    queue,
    // 对话线：从什么时候起写的字不再说进游戏，这件事告诉过它没有
    ...(typeof raw.textNotSaidSince === 'number' ? { textNotSaidSince: raw.textNotSaidSince } : {}),
    ...(typeof raw.textNotSaidTold === 'boolean' ? { textNotSaidTold: raw.textNotSaidTold } : {}),
  }
}

function parseLinkState(raw: unknown): LinkState {
  if (!isRecord(raw)) return {}
  const out: LinkState = {}
  if (isRecord(raw.waiting) && typeof raw.waiting.text === 'string' && typeof raw.waiting.since === 'number') out.waiting = { text: raw.waiting.text, since: raw.waiting.since }
  const r = raw.lastReport
  if (isRecord(r) && typeof r.text === 'string' && typeof r.time === 'number' && (r.type === 'report' || r.type === 'question' || r.type === 'result' || r.type === 'progress' || r.type === 'trouble')) {
    out.lastReport = { type: r.type, text: r.text, time: r.time }
  }
  if (typeof raw.haltedAt === 'number') out.haltedAt = raw.haltedAt
  return out
}

/** Which bot of a squad this data directory is, for good: its name can change. */
function squadId(dataDir: string): string {
  const file = path.join(dataDir, 'squad-id')
  if (!fs.existsSync(file)) fs.writeFileSync(file, randomUUID())
  return fs.readFileSync(file, 'utf8').trim()
}

/** Copies the base's methods and the owner's manuals into the squad's folder, each only where the folder has none. */
function shareKnowledge(from: string, to: string): void {
  for (const name of ['methods.json', 'manuals']) {
    const source = path.join(from, name)
    const target = path.join(to, name)
    if (fs.existsSync(source) && !fs.existsSync(target)) fs.cpSync(source, target, { recursive: true })
  }
}

async function main(): Promise<void> {
  // 相对路径相对 brain/ 目录（和口令文件路径的规矩一样），不看当前目录在哪
  const dataDir = path.resolve(BRAIN_ROOT, process.env.AIPLAYER_DATA_DIR ?? 'data')
  ensureDir(dataDir)

  // ── store ──
  const config = new ConfigStore(dataDir, overridesFromEnv(process.env))
  useBotLanguage(() => config.get().bot.language)
  const log = new ActivityLog(dataDir)
  // A bot in a squad shares a folder with the others: the jobs and claims, the base's methods and the owner's manuals
  const squadSettings = config.squad()
  const sharedDir = squadSettings ? path.resolve(BRAIN_ROOT, squadSettings.dir) : dataDir
  const squad = squadSettings ? new SquadStore(sharedDir, { id: squadId(dataDir), name: config.get().bot.name, role: squadSettings.role }) : undefined
  if (squad) {
    squad.join(Date.now())
    // The leader brings what it knows about the base when the shared folder has nothing yet
    if (squad.role === 'leader') shareKnowledge(dataDir, sharedDir)
    info(`[squad] ${squad.self()} is a ${squad.role} of the squad in ${sharedDir}`)
  }
  // 它写的程序（例程、run_program）每次运行的全量记录：logs/runs/
  const runLogs = new RunLogStore(dataDir)
  const memory = new MemoryStore(dataDir, () => config.get().bot.limits.memoryMaxChars)
  // 手册：默认的随代码发布（brain/manuals），主人写的和改过的在数据目录里；同名时主人的盖住默认的
  const manuals = new ManualStore(path.join(BRAIN_ROOT, 'manuals'), path.join(sharedDir, 'manuals'))
  // 两条线各有一份历史和状态（docs/TALK_WORK.md）。干活线沿用原来的文件名（history.json、agent-state.json）：
  // 只有一条线时留下的历史里大多是干活的记录，原样归它，不用搬；对话线从空的开始（talk-history.json、talk-state.json）。
  // 轮的编号两条线共用一个计数器，日志里不重号。
  const talkStateFile = path.join(dataDir, 'talk-state.json')
  // 头一回带着老数据启动：有干活的历史，却还没有对话线的任何文件
  const migrated = fs.existsSync(path.join(dataDir, 'history.json')) && !fs.existsSync(talkStateFile) && !fs.existsSync(path.join(dataDir, 'talk-history.json'))
  const turnIds = new TurnIds()
  const history = new HistoryStore(dataDir, { ids: turnIds })
  const talkHistory = new HistoryStore(dataDir, { file: 'talk-history.json', ids: turnIds })
  const chatLog = new ChatLog(dataDir)
  const usage = new UsageStore(dataDir)
  const watcherStore = new WatcherStore(dataDir)
  // 基地的做法：主人教的、它自己定过的，怎么做东西的记录
  const methods = new MethodStore(sharedDir)
  // 工作清单：一串交代下来的事还剩哪些没做（两条线和主人共用一份）
  const todo = new TodoStore(dataDir)
  // 对话线派出去的子思维：在想的（helpers-state.json）和想完了的整个过程（helpers/）
  const helperStore = new HelperStore(dataDir)
  // 意见簿：存之前把这台大脑上真正的密钥从附带的现场里抹掉（正常不会出现在里面，这是兜底）
  const feedback = new FeedbackStore(dataDir, {
    secrets: () => {
      const c = config.get()
      const bridgeSettings = config.bridgeSettings()
      let bridgeToken = bridgeSettings.token
      try {
        bridgeToken ||= readBridgeToken(bridgeSettings, BRAIN_ROOT) ?? ''
      } catch {
        /* 口令文件读不到：那就没有可抹的 */
      }
      return [c.panel.password, c.panel.sessionSecret, bridgeToken, ...c.providers.flatMap((p) => [p.apiKey, ...Object.values(p.extraHeaders ?? {})])]
    },
  })
  const resumeFile = new JsonFile<ResumeState | undefined>(path.join(dataDir, 'bridge-state.json'), parseResume, { throttleMs: 250 })
  const agentStateFile = new JsonFile<PersistedAgentState>(path.join(dataDir, 'agent-state.json'), parseAgentState)
  const talkState = new JsonFile<PersistedAgentState>(talkStateFile, parseAgentState)
  const linkStateFile = new JsonFile<LinkState>(path.join(dataDir, 'lines-state.json'), parseLinkState)
  // 对话线的状态文件头一次启动就写下：以后凭它知道“已经是两条线了”，不会把后来才出现的 history.json 当成老数据
  if (!fs.existsSync(talkStateFile)) talkState.set(talkState.get())
  if (migrated) {
    log.add({
      kind: 'info',
      text: _('Brain upgrade: from this start on, the brain has a talk line and a work line. The old conversation history and unfinished events go to the work line (the queued "someone spoke" events go to the talk line), and the talk line starts with an empty history; memory and manuals are shared by both lines and are still there.'),
    })
  }
  for (const note of config.upgradeNotes) log.add({ kind: 'info', text: note })

  // ── 本地资料（任务书、物品表）：启动时读一次；没有的部分，相关工具改问服务器 ──
  const packdata = loadPackData(path.resolve(BRAIN_ROOT, config.packdataDir()), (message) => info(`[packdata] ${message}`))
  // 物品图标的图集（面板的物品栏用）：SQLite 模式已随 packdata 打开；否则启动时核对一次它和物品表是不是同一次导出的
  const ownedIcons = packdata.icons === undefined ? loadItemIcons(packdata.dir, (message) => info(`[packdata] ${message}`)) : undefined
  const itemIcons = packdata.icons ?? ownedIcons
  // ── 自己出设计：跑程序的沙箱、图纸草稿（drafts/）、主人传的图片（images/）──
  // 服务器回来的东西（背包、箱子、任务结果、事件）给模型看时，名字都用本地物品表里的中文名
  // 物品和流体都用游戏里的中文名（身体给的是英文）
  useLocalNames(packdata.items, packdata.fluids)
  const design = new DesignWorkspace({ dataDir, packdata })
  const planner = new PlannerWorkspace({ directory: path.join(dataDir, 'production-plans'), packdata, engine: new PlannerEngine() })
  const firstPerson = new FirstPersonRenderer(packdata)
  const pictures = new PictureStore(dataDir)

  // ── bridge ──
  const bridgeClient = new BridgeClient({
    address: () => {
      const b = config.bridgeSettings()
      return { host: b.host, port: b.port }
    },
    token: () => readBridgeToken(config.bridgeSettings(), BRAIN_ROOT),
    clientName: `brain/${VERSION}`,
    requestTimeoutMs: config.bridgeSettings().requestTimeoutMs,
    resume: {
      load: () => resumeFile.get(),
      save: (state) => {
        // 续传位置落盘必须是 lastSeq 之后的事件都已经交给 agent；这里是同步分发，所以成立
        if (state !== undefined) resumeFile.set(state)
      },
    },
    log: (message) => info(`[bridge] ${message}`),
  })
  const bridge = new BridgeApi(bridgeClient)

  // ── 模型：两条线各用各的。哪条线选的服务商或模型变了就重建它的客户端，agent 那边不用知道 ──
  const llms: Record<LineName, { client: LlmClient | undefined; fingerprint: string }> = { talk: { client: undefined, fingerprint: '' }, work: { client: undefined, fingerprint: '' } }
  const refreshLlm = (line: LineName): boolean => {
    const provider = config.lineProvider(line)
    const fingerprint = JSON.stringify(provider ?? null)
    if (fingerprint === llms[line].fingerprint) return false
    llms[line].fingerprint = fingerprint
    try {
      // 用量记在同一本账上：每日 token 上限是两条线合计的
      llms[line].client = provider ? createClient(provider, { onUsage: (record) => usage.add(record.usage) }) : undefined
    } catch (e) {
      llms[line].client = undefined
      info(`[llm] the provider chosen for the ${line} line cannot be used: ${errorText(e)}`)
    }
    return true
  }
  refreshLlm('talk')
  refreshLlm('work')
  // 子思维的模型：主人给它单独选了才有自己的客户端，没选时是 undefined，Lines 里退回对话线的。用量记在同一本账上
  const helperLlm: { client: LlmClient | undefined; fingerprint: string } = { client: undefined, fingerprint: '' }
  const refreshHelperLlm = (): void => {
    const provider = config.helperProvider()
    const fingerprint = JSON.stringify(provider ?? null)
    if (fingerprint === helperLlm.fingerprint) return
    helperLlm.fingerprint = fingerprint
    try {
      helperLlm.client = provider ? createClient(provider, { onUsage: (record) => usage.add(record.usage) }) : undefined
    } catch (e) {
      helperLlm.client = undefined
      info(`[llm] the provider chosen for helpers cannot be used (they use the talk line's for now): ${errorText(e)}`)
    }
  }
  refreshHelperLlm()
  const lineModel = (line: LineName) => ({
    llm: () => llms[line].client,
    name: () => {
      const active = config.lineSelection(line)
      return active ? `${active.provider.label} / ${modelDisplayName(active.model)}` : undefined
    },
    canSee: () => config.lineSelection(line)?.model.vision === true,
  })

  // ── agent：对话线和干活线 ──
  let agent: Lines
  let presence: Presence | undefined
  const watchers = new WatcherScheduler({
    store: watcherStore,
    bridge,
    botName: () => config.get().bot.name,
    isConnected: () => bridgeClient.status().state === 'connected',
    isBotOnline: () => agent.status().botOnline,
    onFire: (w, meta) => {
      const reason = w.trigger.kind === 'time' ? _('A reminder it set is due') : _('A watcher it set triggered')
      // Wake from automatic idle-offline if needed, then deliver the event.
      void (presence?.comeBack(reason) ?? Promise.resolve()).finally(() => agent.handleEvent(watcherEvent(w, Date.now(), meta)))
    },
    log: (entry) => log.add(entry),
  })
  const reminders = {
    add: (dueAt: number, note: string, line?: 'talk' | 'work') => {
      const w = watchers.add(dueAt, note, line)
      return { id: w.id, dueAt }
    },
    list: () => watchers.listReminders(),
    remove: (id: string) => watchers.remove(id),
  }
  const watcherAccess = {
    addWatcher: (input: Parameters<WatcherScheduler['addWatcher']>[0]) => watchers.addWatcher(input),
    list: () => watchers.list(),
    listActive: (line: LineName) =>
      watchers.listActive(line).map((w) => ({
        id: w.id,
        note: w.note,
        mode: w.mode,
        kind: w.trigger.kind,
        ...(w.label !== undefined ? { label: w.label } : {}),
      })),
    remove: (id: string) => watchers.remove(id),
    removeByLabel: (label: string) => watchers.removeByLabel(label),
  }
  agent = new Lines({
    settings: (line) => toAgentSettings(config.get(), line),
    models: {
      talk: lineModel('talk'),
      work: lineModel('work'),
      helper: {
        llm: () => helperLlm.client,
        name: () => {
          const picked = config.helperSelection()
          return picked ? `${picked.provider.label} / ${modelDisplayName(picked.model)}` : undefined
        },
        canSee: () => config.helperSelection()?.model.vision === true,
      },
    },
    helperSteps: () => config.get().bot.limits.helperMaxSteps,
    helperStore,
    // 身体是自动下线的：有真人进服时 presence 会把它叫上来，对话线等它上线了再被叫醒
    awayIdle: () => config.get().bot.awayIdle,
    pictures,
    bridge,
    memory,
    manuals,
    packdata,
    design,
    planner,
    firstPerson,
    feedback,
    methods,
    todo,
    ...(squad ? { squad } : {}),
    squadBody: {
      away: () => config.get().bot.awayIdle,
      comeBack: () => presence?.comeBack(_('The squad has something for it')) ?? Promise.resolve(),
      set: async (online) => {
        const { bot } = config.get()
        const status = await bridge.botStatus(bot.name).catch((e: unknown) => {
          if (e instanceof BridgeError && (e.code === 'not_found' || e.code === 'offline')) return undefined
          throw e
        })
        // Written down first: when it goes offline, that is then not taken for someone having thrown it out
        config.update((c) => {
          c.bot.wantOnline = online
          c.bot.awayIdle = false
        })
        if (online && !status?.online) await bridge.botSpawn(spawnParams(bot))
        if (!online && status?.online) await bridge.botDespawn(bot.name)
      },
    },
    versions: () => {
      const mod = bridgeClient.status().hello?.modVersion
      return { brain: VERSION, ...(mod !== undefined ? { mod } : {}) }
    },
    reminders,
    watchers: watcherAccess,
    histories: { talk: talkHistory, work: history },
    log,
    chatLog,
    todayTokens: () => usage.todayTokens(),
    persist: {
      talk: { load: () => talkState.get(), save: (state) => talkState.set(state) },
      work: { load: () => agentStateFile.get(), save: (state) => agentStateFile.set(state) },
      links: { load: () => linkStateFile.get(), save: (state) => linkStateFile.set(state) },
    },
    runLogs,
    migrated,
  })

  // 自动上下线（默认关）：没有真人、没有事，过一阵自己下线；有真人进服、面板上发指令、提醒到点再上来
  presence = new Presence({
    settings: () => {
      const { bot } = config.get()
      return { botName: bot.name, skin: bot.skin, wantOnline: bot.wantOnline, enabled: bot.presence.idleOffline, idleMinutes: bot.presence.idleMinutes, away: bot.awayIdle }
    },
    setAway: (away) => {
      if (config.get().bot.awayIdle !== away) config.update((c) => void (c.bot.awayIdle = away))
    },
    bridge,
    connected: () => bridgeClient.status().state === 'connected',
    online: () => agent.status().botOnline,
    busy: () => agent.busy(),
    log: (entry) => log.add(entry),
  })
  const presenceTimer = setInterval(() => void presence?.tick(), PRESENCE_TICK_MS)
  presenceTimer.unref()

  /** 面板上按过“上线”的 bot，连上游戏后要确保它在。它是自动下线的就不叫：等真人进服、指令或提醒。 */
  const ensureBotOnline = async (): Promise<void> => {
    const { name } = config.get().bot
    if (!config.get().bot.wantOnline || config.get().bot.awayIdle) return
    try {
      const list = await bridge.botList()
      const online = (list.bots ?? []).some((b) => b.name.toLowerCase() === name.toLowerCase() && b.online)
      if (online) return
      // 握手后补发的事件里可能有“它被踢了”，那会把选择改成下线：以查完之后的为准
      if (!config.get().bot.wantOnline) return
      await bridge.botSpawn(spawnParams(config.get().bot))
      log.add({ kind: 'info', text: _('{{name}} was not online after connecting to the game, so it was brought online.', { name }) })
    } catch (e) {
      log.add({ kind: 'error', text: _('Tried to bring {{name}} online, but it failed: {{error}}', { name, error: errorText(e) }) })
    }
  }

  // bot 下线的三种情况：面板上点了“下线”（那时已经把选择记成下线）、服务器在关（重启后它会自己回来，选择不变）、
  // 被踢或被别的客户端弄下线。最后一种要把选择改成“下线”：否则大脑下次重连时会把它再叫出来，和踢它的人对着干。
  let serverStopping = false
  bridgeClient.onEvent((event) => {
    if (event.event === 'server.stopping') serverStopping = true
    if (event.event === 'bot.despawned') {
      const { name, wantOnline, awayIdle } = config.get().bot
      const mine = typeof event.data.bot === 'string' && event.data.bot.toLowerCase() === name.toLowerCase()
      const reason = typeof event.data.reason === 'string' ? event.data.reason : ''
      // 它自己自动下线的不算“被弄下线”；改名字、换皮肤时的下线马上又上来（rejoin），也不算
      if (mine && wantOnline && !awayIdle && !serverStopping && reason !== 'server stopping' && event.data.rejoin !== true) {
        config.update((c) => {
          c.bot.wantOnline = false
        })
        log.add({
          kind: 'error',
          text: reason
            ? _('{{name}} was taken offline ({{reason}}). It stays offline until someone clicks "Go online" on the panel.', { name, reason })
            : _('{{name}} was taken offline (reason unknown). It stays offline until someone clicks "Go online" on the panel.', { name }),
        })
      }
    }
    presence?.onEvent(event)
    agent.handleBridgeEvent(event)
    if (event.event === 'bot.spawned') watchers.notifyOnline()
  })
  bridgeClient.onReady((ready) => {
    serverStopping = false
    log.add({ kind: 'info', text: _('Connected to the game server (mod {{version}}).', { version: ready.hello.modVersion ?? '?' }) })
    void ensureBotOnline()
      .then(() => agent.onBridgeReady(ready))
      .then(() => {
        watchers.notifyOnline()
        return presence?.onReady()
      })
  })
  let wasConnected = false
  bridgeClient.onStatus((status) => {
    if (status.state === 'connected') {
      wasConnected = true
      return
    }
    agent.onBridgeDisconnected()
    presence?.onDisconnected()
    if (wasConnected) {
      wasConnected = false
      log.add({
        kind: 'error',
        text: status.lastError
          ? _('Lost the connection to the game server ({{error}}); reconnecting.', { error: status.lastError })
          : _('Lost the connection to the game server; reconnecting.'),
      })
    }
  })
  let bridgeFingerprint = JSON.stringify(config.bridgeSettings())
  config.onChange(() => {
    const talkChanged = refreshLlm('talk')
    if (refreshLlm('work') || talkChanged) agent.notifyConfigChanged()
    refreshHelperLlm()
    // 面板上改了 bridge 的端口或口令：断开，按新的参数重连
    const next = JSON.stringify(config.bridgeSettings())
    if (next !== bridgeFingerprint) {
      bridgeFingerprint = next
      log.add({ kind: 'info', text: _('The bridge connection settings changed; reconnecting with the new settings.') })
      bridgeClient.restart()
    }
  })

  // ── 面板 ──
  const panel = new PanelServer({
    comeBack: (reason) => presence?.comeBack(reason) ?? Promise.resolve(),
    config,
    memory,
    usage,
    log,
    history,
    talkHistory,
    manuals,
    design,
    planner,
    feedback,
    pictures,
    ...(packdata.textures ? { textures: packdata.textures } : {}),
    ...(packdata.structures ? { structures: packdata.structures } : {}),
    ...(packdata.guide ? { guide: packdata.guide } : {}),
    ...(packdata.tooltips ? { tooltips: packdata.tooltips } : {}),
    methods,
    methodsEnv: () => ({ book: packdata.recipes, items: packdata.items, fluids: packdata.fluids }),
    todo,
    icons: itemIcons ?? false,
    bridge,
    bridgeStatus: () => bridgeClient.status(),
    agent,
    reminders,
    watchers: { list: () => watchers.list(), remove: (id: string) => watchers.remove(id) },
    runs: runLogs,
    // 测试连接也花 token，一样记账
    testConnection: (provider) => testConnection(provider, { onUsage: (record) => usage.add(record.usage) }),
    listModels: (provider) => listRemoteModels(provider),
    skinPictures: new SkinPictures({ dir: path.join(dataDir, 'skins') }),
  })
  const want = config.panelAddress()
  const bound = await panel.listen(want.host, want.port)
  const shownHost = bound.host.includes(':') ? `[${bound.host}]` : bound.host
  info(`[panel] panel address: http://${shownHost}:${bound.port}/`)
  const pages = new PanelFiles()
  if (!pages.built()) info(`[panel] the panel's pages are not built (${pages.root} is missing): run pnpm build:panel in brain/; the API works meanwhile`)
  if (config.passwordGenerated) {
    info(`[panel] first start: generated the panel password: ${config.get().panel.password}`)
    info(`[panel] the password is saved in ${config.file} (panel.password); edit that file to change it`)
  } else {
    info(`[panel] the panel password is panel.password in ${config.file}`)
  }
  info(`[store] data directory: ${dataDir}`)
  if (!config.lineProvider('work') || !config.lineProvider('talk')) info('[llm] no model provider is configured yet: add one on the panel under Settings → Models')
  const b = config.bridgeSettings()
  if (b.token.length === 0 && b.tokenFile.length === 0) {
    info('[bridge] no bridge token file is configured yet, so the brain is not connecting to the game: set it on the panel under Settings, or with the AIPLAYER_BRIDGE_TOKEN_FILE environment variable')
  }

  bridgeClient.start()
  watchers.start()
  agent.start()

  // ── 退出 ──
  let stopping = false
  const shutdown = (signal: string): void => {
    if (stopping) return
    stopping = true
    info(`received ${signal}, shutting down`)
    const force = setTimeout(() => process.exit(1), 8000)
    force.unref()
    void (async () => {
      watchers.stop()
      await Promise.all([agent.stop(), planner.close(), firstPerson.close()])
      ownedIcons?.close?.()
      squad?.close()
      packdata.close?.()
      bridgeClient.stop()
      await panel.close()
      resumeFile.flush()
      chatLog.flush()
      process.exit(0)
    })()
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('unhandledRejection', (reason) => {
    console.error('[main] unhandled rejection:', reason)
  })
}

main().catch((e) => {
  console.error('[main] startup failed:', e instanceof Error ? (e.stack ?? e.message) : e)
  process.exit(1)
})
