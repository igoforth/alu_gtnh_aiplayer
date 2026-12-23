// i18n-domain: agent (its text goes to the activity log, which the model reads back)
// Assembles and starts the brain service.
//   node src/main.ts
// Environment variables: AIPLAYER_DATA_DIR, AIPLAYER_PANEL_HOST, AIPLAYER_PANEL_PORT,
//          AIPLAYER_BRIDGE_HOST, AIPLAYER_BRIDGE_PORT, AIPLAYER_BRIDGE_TOKEN, AIPLAYER_BRIDGE_TOKEN_FILE,
//          AIPLAYER_PACKDATA, AIPLAYER_PACK_VERSION, AIPLAYER_SQUAD_DIR, AIPLAYER_SQUAD_ROLE,
//          AIPLAYER_WORLD_ID, AIPLAYER_WORLD_NAME (the world the server has loaded: store/world.ts),
//          AIPLAYER_MANAGED (started by the game server's mod: managed.ts), with AIPLAYER_IDENTITY and AIPLAYER_SEED_FROM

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
import { probeWorld } from './bridge/probe.ts'
import { readBridgeToken } from './bridge/token.ts'
import type { ResumeState } from './bridge/client.ts'
import { DesignWorkspace } from './design/index.ts'
import { ChatGptAccount, createClient, listRemoteModels, testConnection, useChatGptAccount } from './llm/index.ts'
import type { LlmClient } from './llm/index.ts'
import { loadItemIcons } from './packdata/icons.ts'
import { preparePackData } from './packdata/fetch.ts'
import { loadPackData } from './packdata/index.ts'
import { useLocalNames } from './tools/format.ts'
import { tunnelKey } from './panel/auth.ts'
import { ServerSettingsStore } from './store/server-settings.ts'
import { WorldSettingsStore } from './store/world-settings.ts'
import { openWorld, worldFromEnv, worldLabel, worldOf } from './store/world.ts'
import { PanelServer } from './panel/server.ts'
import { SkinPictures, lookUpSkin } from './panel/skin.ts'
import { PanelFiles } from './panel/static.ts'
import { EXIT_CONFIG, Managed, ManagedStartError, isManaged } from './managed.ts'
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
import { seedIdentity } from './store/identity.ts'
import { SquadStore } from './store/squad.ts'
import { TodoStore } from './store/todo.ts'
import { PictureStore } from './store/pictures.ts'
import type { BrainConfig, ModelConfig } from './store/config.ts'
import { ensureDir } from './store/files.ts'
import { HistoryStore, TurnIds } from './store/history.ts'
import { JsonFile } from './store/json-file.ts'
import { ManualStore } from './store/manuals.ts'
import { MemoryStore } from './store/memory.ts'
import { WatcherStore } from './store/watchers.ts'
import { UsageStore } from './store/usage.ts'
import type { LineName } from './tools/index.ts'
import { useTimeZone } from './time-zone.ts'
import { errorText, isRecord, stringsOf } from './util.ts'
import { VERSION } from './version.ts'

/** How often to check whether it is time to go offline automatically. */
const PRESENCE_TICK_MS = 1000
const BRAIN_ROOT = path.resolve(import.meta.dirname, '..')

function info(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`)
}

/**
 * One line's settings: things like the name and owners are the same for both lines, while the step limit per turn and
 * the compaction threshold are separate.
 */
function toAgentSettings(c: BrainConfig, line: LineName, environment: { name: string; rules: string }, model?: ModelConfig): AgentSettings {
  return {
    ...(model?.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    ...(model?.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}),
    botName: c.bot.name,
    aliases: c.bot.aliases,
    owners: c.bot.owners,
    persona: c.bot.systemPrompt,
    job: c.bot.job,
    environment,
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

/** What a model's settings say about its context, for the limits that follow from it (agent/window.ts). */
function windowOf(model: ModelConfig | undefined): { contextWindow?: number; maxOutputTokens?: number } {
  return {
    ...(model?.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    ...(model?.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}),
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
    // Talk line: since when written text is no longer spoken in the game, and whether it has been told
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

/**
 * Copies what the leader knows into the squad's folder, each only where the folder has none: the owner's manuals, and
 * the base's methods of the loaded world.
 */
function shareKnowledge(own: { dir: string; worldDir: string }, squad: { dir: string; worldDir: string }): void {
  for (const [source, target] of [
    [path.join(own.dir, 'manuals'), path.join(squad.dir, 'manuals')],
    [path.join(own.worldDir, 'methods.json'), path.join(squad.worldDir, 'methods.json')],
  ] as const) {
    if (fs.existsSync(source) && !fs.existsSync(target)) fs.cpSync(source, target, { recursive: true })
  }
}

/** How long a brain started by hand waits for the body to say which world is loaded before it opens its stores. */
const WORLD_PROBE_MS = 3000
/** The exit code for "start me again": the server has loaded another world than the one this brain opened. */
const EXIT_OTHER_WORLD = 75

async function main(): Promise<void> {
  // Started by the game server's mod: the bridge token comes on standard input, which then stays open for as long as
  // the server lives. Until the service is up, the server going away just ends the process
  const managed = isManaged(process.env)
    ? await Managed.start({ input: process.stdin, parentGoneEarly: () => process.exit(0), log: (message) => info(`[managed] ${message}`) })
    : undefined

  // Relative paths are relative to brain/ (the same rule as for the token file's path), regardless of the current
  // directory
  const dataDir = path.resolve(BRAIN_ROOT, process.env.AIPLAYER_DATA_DIR ?? 'data')
  ensureDir(dataDir)

  // ── store ──
  // A squad member the mod starts has its config made from its identity and the leader's settings (store/identity.ts)
  if (managed) {
    const seedFrom = process.env.AIPLAYER_SEED_FROM
    await seedIdentity({ dataDir, ...(seedFrom ? { seedFrom: path.resolve(BRAIN_ROOT, seedFrom) } : {}), lookUpSkin, log: (message) => info(`[identity] ${message}`) })
  }
  const config = new ConfigStore(dataDir, { ...overridesFromEnv(process.env), ...(managed ? { bridgeToken: managed.token } : {}) })
  useBotLanguage(() => config.get().bot.language)
  const log = new ActivityLog(dataDir)
  // A bot in a squad shares a folder with the others: who is in it, the base's methods and the owner's manuals
  const squadSettings = config.squad()
  const sharedDir = squadSettings ? path.resolve(BRAIN_ROOT, squadSettings.dir) : dataDir
  const identity = managed ? process.env.AIPLAYER_IDENTITY : undefined
  const squad = squadSettings ? new SquadStore(sharedDir, { id: squadId(dataDir), name: config.get().bot.name, role: squadSettings.role, ...(identity ? { identity } : {}) }) : undefined
  // A member the mod started is in the game for as long as its brain runs: being started is being summoned
  const summoned = managed !== undefined && squad?.role === 'member'
  // Which world the server has loaded decides which folder the stores of one world open (store/world.ts). The mod
  // tells the brains it starts; one started by hand asks the body, and when the body cannot be reached yet it opens
  // the world of its last session
  let reportedWorld = managed ? worldFromEnv(process.env) : undefined
  if (!managed) {
    try {
      const b = config.bridgeSettings()
      const token = readBridgeToken(b, BRAIN_ROOT)
      const probed = token !== undefined ? await probeWorld({ host: b.host, port: b.port, token, clientName: `brain/${VERSION} world-probe`, timeoutMs: WORLD_PROBE_MS }) : undefined
      reportedWorld = worldOf(probed?.worldId, probed?.worldName)
    } catch {
      /* No token yet: the connection made below says so */
    }
  }
  const opened = openWorld({ dataDir, sharedDir, world: reportedWorld, log: (message) => info(`[world] ${message}`) })
  const world = opened.world
  /** This bot's files of the loaded world, and the squad's. */
  const worldData = opened.botDir
  const worldShared = opened.sharedDir
  if (world) info(`[world] ${reportedWorld ? '' : 'the game server could not be asked, so this is the world of the last session: '}${worldLabel(world)} (${world.id}); its files are in ${worldData}`)
  if (squad) {
    squad.join(Date.now())
    // The leader brings what it knows about the base when the shared folder has nothing yet
    if (squad.role === 'leader') shareKnowledge({ dir: dataDir, worldDir: worldData }, { dir: sharedDir, worldDir: worldShared })
    info(`[squad] ${squad.self()} is a ${squad.role} of the squad in ${sharedDir}`)
  }
  // The ChatGPT sign-in is one for the whole squad (llm/chatgpt-account.ts): every bot's models use the tokens in the
  // shared folder, and whichever needs a fresh one renews it for all
  const chatgpt = new ChatGptAccount({ dir: path.join(sharedDir, 'chatgpt'), log: info })
  useChatGptAccount(chatgpt)
  // The full record of every run of the programs it writes (routines, run_program): logs/runs/
  const runLogs = new RunLogStore(dataDir)
  // What the owner set for the whole server, shared by the squad: the time zone of the clock the bots read
  const serverSettings = new ServerSettingsStore(sharedDir)
  useTimeZone(() => serverSettings.get().timezone)
  // The owner's name and rules for this world, shared by the squad
  const worldSettings = new WorldSettingsStore({ worldDir: world ? worldShared : undefined, config, adopt: opened.adoptedHere && squad?.role !== 'member' })
  const memory = new MemoryStore(worldData, () => config.get().bot.limits.memoryMaxChars)
  // Manuals: the defaults ship with the code (brain/manuals), those the owner wrote or changed are in the data
  // directory; with the same name, the owner's overrides the default
  const manuals = new ManualStore(path.join(BRAIN_ROOT, 'manuals'), path.join(sharedDir, 'manuals'))
  // Each line has its own history and state (docs/TALK_WORK.md). The work line keeps the original file names
  // (history.json, agent-state.json): the history from when there was a single line is mostly records of work, so it
  // stays with it and needn't be moved; the talk line starts empty (talk-history.json, talk-state.json).
  // Both lines share one counter for turn numbers, so none repeats in the log.
  const talkStateFile = path.join(worldData, 'talk-state.json')
  // The first start with old data: there is a work history but no file of the talk line yet
  const migrated = fs.existsSync(path.join(worldData, 'history.json')) && !fs.existsSync(talkStateFile) && !fs.existsSync(path.join(worldData, 'talk-history.json'))
  const turnIds = new TurnIds()
  const history = new HistoryStore(worldData, { ids: turnIds })
  const talkHistory = new HistoryStore(worldData, { file: 'talk-history.json', ids: turnIds })
  const chatLog = new ChatLog(worldData)
  const usage = new UsageStore(dataDir)
  const watcherStore = new WatcherStore(worldData)
  // Base methods: records of how things are made, taught by the owner or decided by the bot itself
  const methods = new MethodStore(worldShared)
  // The to-do list: what is still open of a series of things it was told to do (one list shared by both lines and the
  // owner)
  const todo = new TodoStore(worldData)
  // Helpers the talk line sent off: those still thinking (helpers-state.json) and the whole course of the finished
  // ones (helpers/)
  const helperStore = new HelperStore(worldData)
  // Feedback book, one for the whole squad: before saving, removes this brain's real secrets from the attached context
  // (they normally don't appear in it; this is a safety net)
  const feedback = new FeedbackStore(sharedDir, {
    secrets: () => {
      const c = config.get()
      const bridgeSettings = config.bridgeSettings()
      let bridgeToken = bridgeSettings.token
      try {
        bridgeToken ||= readBridgeToken(bridgeSettings, BRAIN_ROOT) ?? ''
      } catch {
        /* The token file can't be read: then there is nothing to remove */
      }
      return [c.panel.password, c.panel.sessionSecret, bridgeToken, ...chatgpt.secrets(), ...c.providers.flatMap((p) => [p.apiKey, ...Object.values(p.extraHeaders ?? {})])]
    },
  })
  // What this bot noted before it wrote the squad's book goes into it
  const adopted = feedback.adopt(dataDir)
  if (adopted > 0) info(`[feedback] moved ${adopted} entries of this bot's own feedback book into the squad's`)
  const resumeFile = new JsonFile<ResumeState | undefined>(path.join(dataDir, 'bridge-state.json'), parseResume, { throttleMs: 250 })
  const agentStateFile = new JsonFile<PersistedAgentState>(path.join(worldData, 'agent-state.json'), parseAgentState)
  const talkState = new JsonFile<PersistedAgentState>(talkStateFile, parseAgentState)
  const linkStateFile = new JsonFile<LinkState>(path.join(worldData, 'lines-state.json'), parseLinkState)
  // Write the talk line's state file at the very first start: from then on it shows that there are already two lines,
  // so a history.json that appears later isn't taken for old data
  if (!fs.existsSync(talkStateFile)) talkState.set(talkState.get())
  if (migrated) {
    log.add({
      kind: 'info',
      text: _('Brain upgrade: from this start on, the brain has a talk line and a work line. The old conversation history and unfinished events go to the work line (the queued "someone spoke" events go to the talk line), and the talk line starts with an empty history; memory and manuals are shared by both lines and are still there.'),
    })
  }
  for (const note of config.upgradeNotes) log.add({ kind: 'info', text: note })

  // ── Local packdata (quest book, item table): read once at startup; for parts that are missing, the tools involved
  // ask the server ──
  const packdataDir = path.resolve(BRAIN_ROOT, config.packdataDir())
  // A directory without a dataset gets the one pinned for the server's pack version first (packdata/fetch.ts). The
  // start waits for that download, up to three minutes, because everything below is built on what is read here
  await preparePackData({ dir: packdataDir, log: (message) => info(`[packdata] ${message}`) }).ready
  const packdata = loadPackData(packdataDir, (message) => info(`[packdata] ${message}`))
  // The atlas of item icons (for the panel's inventory): in SQLite mode it was opened along with the packdata;
  // otherwise check once at startup whether it comes from the same export as the item table
  const ownedIcons = packdata.icons === undefined ? loadItemIcons(packdata.dir, (message) => info(`[packdata] ${message}`)) : undefined
  const itemIcons = packdata.icons ?? ownedIcons
  // When things from the server (inventory, chests, task results, events) are shown to the model, their names are the
  // local ones from the item table
  // Both items and fluids use the names in the local packdata (the body gives English)
  // ── Making its own designs: the program sandbox, blueprint drafts (drafts/), images the owner uploaded (images/)
  // ──
  useLocalNames(packdata.items, packdata.fluids)
  const design = new DesignWorkspace({ dataDir, packdata })
  const planner = new PlannerWorkspace({ directory: path.join(sharedDir, 'production-plans'), packdata, engine: new PlannerEngine() })
  const adoptedPlans = await planner.store.adopt(path.join(dataDir, 'production-plans'))
  if (adoptedPlans > 0) info(`[planner] moved ${adoptedPlans} of this bot's own production analyses into the squad's`)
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
        // The resume position may only be saved once every event up to lastSeq has been handed to the agent; dispatch
        // is synchronous here, so that holds
        if (state !== undefined) resumeFile.set(state)
      },
    },
    log: (message) => info(`[bridge] ${message}`),
  })
  const bridge = new BridgeApi(bridgeClient)

  // ── Models: each line uses its own. When the provider or model chosen for a line changes, its client is rebuilt,
  // and the agent needn't know ──
  const llms: Record<LineName, { client: LlmClient | undefined; fingerprint: string }> = { talk: { client: undefined, fingerprint: '' }, work: { client: undefined, fingerprint: '' } }
  const refreshLlm = (line: LineName): boolean => {
    const provider = config.lineProvider(line)
    const fingerprint = JSON.stringify(provider ?? null)
    if (fingerprint === llms[line].fingerprint) return false
    llms[line].fingerprint = fingerprint
    try {
      // Usage goes on the same account: the daily token limit covers both lines together
      llms[line].client = provider ? createClient(provider, { onUsage: (record) => usage.add(record.usage) }) : undefined
    } catch (e) {
      llms[line].client = undefined
      info(`[llm] the provider chosen for the ${line} line cannot be used: ${errorText(e)}`)
    }
    return true
  }
  refreshLlm('talk')
  refreshLlm('work')
  // The helpers' model: they have a client of their own only when the owner chose a model for them; otherwise it is
  // undefined and Lines falls back to the talk line's. Usage goes on the same account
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
    window: () => windowOf(config.lineSelection(line)?.model),
  })

  // What the lines read as "this world": the owner's name for it, or the save's name while the owner gave none
  const shownWorldSettings = (): { name: string; rules: string } => {
    const set = worldSettings.get()
    return { name: set.name || (world?.name ?? ''), rules: set.rules }
  }
  // The last session was in another world: each line is told once, at its next turn
  const worldChange = opened.record.untold()

  // ── agent: talk line and work line ──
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
    settings: (line) => toAgentSettings(config.get(), line, shownWorldSettings(), config.lineSelection(line)?.model),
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
        window: () => windowOf(config.helperSelection()?.model),
      },
    },
    helperSteps: () => config.get().bot.limits.helperMaxSteps,
    helperStore,
    // The body is offline automatically: when a real person joins, presence calls it up, and the talk line is woken
    // once it is online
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
    ...(worldChange ? { worldChange, worldChangeTold: (line: LineName) => opened.record.told(line) } : {}),
  })
  // The log is told at the first start in the world; a line that has not had a turn since is told after a restart too
  if (worldChange && worldChange.lines.length === 2) {
    log.add({ kind: 'info', text: _('The game server has loaded a different world: "{{world}}" (the last session was in "{{from}}"). What belongs to one world (memory, to-do list, reminders, conversations, base methods, the world\'s name and rules) is this world\'s now; the other world\'s is kept for when it is loaded again.', { world: worldLabel(worldChange.world), from: worldLabel(worldChange.from) }) })
  }

  // Automatic login and logout (off by default): with no real person and nothing to do it goes offline by itself
  // after a while; it comes back when a real person joins, a command is sent from the panel, or a reminder comes due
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

  /**
   * For a bot that was brought online from the panel, make sure it is there after connecting to the game. When it is
   * offline automatically it isn't called: it waits for a real person to join, a command or a reminder.
   */
  const ensureBotOnline = async (): Promise<void> => {
    const { name } = config.get().bot
    if (summoned && !config.get().bot.wantOnline) config.update((c) => void (c.bot.wantOnline = true))
    if (!config.get().bot.wantOnline || config.get().bot.awayIdle) return
    try {
      const list = await bridge.botList()
      const online = (list.bots ?? []).some((b) => b.name.toLowerCase() === name.toLowerCase() && b.online)
      if (online) return
      // The events replayed after the handshake may include "it was kicked", which changes the choice to offline: go
      // by what holds after the check
      if (!config.get().bot.wantOnline) return
      await bridge.botSpawn(spawnParams(config.get().bot))
      log.add({ kind: 'info', text: _('{{name}} was not online after connecting to the game, so it was brought online.', { name }) })
    } catch (e) {
      log.add({ kind: 'error', text: _('Tried to bring {{name}} online, but it failed: {{error}}', { name, error: errorText(e) }) })
    }
  }

  // There are three ways the bot goes offline: "take offline" was clicked on the panel (the choice was already
  // recorded as offline then), the server is shutting down (it comes back by itself after the restart, and the choice
  // doesn't change), or it was kicked or logged out by another client. In the last case the choice has to change to
  // offline: otherwise the brain would call it out again at the next reconnect, working against whoever kicked it.
  let serverStopping = false
  // The last event the body had sent when this brain connected: what comes with a seq up to it is replayed
  let connectedAtSeq = 0
  // The server turned out to have another world loaded than the one this brain opened: nothing it sends is taken
  let otherWorld = false
  let leave: ((signal: string, code: number) => void) | undefined
  bridgeClient.onEvent((event) => {
    if (otherWorld) return
    if (event.event === 'server.stopping') serverStopping = true
    if (event.event === 'bot.despawned') {
      const { name, wantOnline, awayIdle } = config.get().bot
      const mine = typeof event.data.bot === 'string' && event.data.bot.toLowerCase() === name.toLowerCase()
      const reason = typeof event.data.reason === 'string' ? event.data.reason : ''
      // A member the game server starts is in the game for as long as its brain runs. Among the events it missed is
      // the logout the server gave its body when its brain last ended (it was sent out, or given up after ending
      // too often): that is why it was out, not someone taking it out of the game now
      const beforeThisStart = summoned && typeof event.seq === 'number' && event.seq <= connectedAtSeq
      // Going offline automatically by itself doesn't count as "being taken offline"; nor does the logout during a
      // rename or skin change, which is followed at once by a login (rejoin)
      if (mine && wantOnline && !awayIdle && !serverStopping && reason !== 'server stopping' && event.data.rejoin !== true && !beforeThisStart) {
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
    // A brain started by hand outlives the game server, which may come back with another world; and one that could
    // not ask at startup learns the world only now. Its stores are open for one world, so it ends and is started
    // again (the mod's own brains never get here: they end with the server)
    const here = worldOf(ready.hello.worldId, ready.hello.worldName)
    if (here && here.id !== world?.id) {
      otherWorld = true
      info(`[world] the game server has loaded ${worldLabel(here)} (${here.id}), not ${world ? `${worldLabel(world)} (${world.id})` : 'a server without world ids'}, which this brain opened: ending so that the next start opens that world's files`)
      // Noted now, so that the next start opens it even if the server cannot be asked then
      opened.record.enter(here, Date.now())
      leave?.('the game server loading another world', EXIT_OTHER_WORLD)
      return
    }
    serverStopping = false
    connectedAtSeq = ready.hello.seq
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
    // The bridge's port or token was changed on the panel: disconnect and reconnect with the new parameters
    const next = JSON.stringify(config.bridgeSettings())
    if (next !== bridgeFingerprint) {
      bridgeFingerprint = next
      log.add({ kind: 'info', text: _('The bridge connection settings changed; reconnecting with the new settings.') })
      bridgeClient.restart()
    }
  })

  // ── Panel ──
  const panel = new PanelServer({
    comeBack: (reason) => presence?.comeBack(reason) ?? Promise.resolve(),
    config,
    worldSettings,
    serverSettings,
    world: () => world,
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
    ...(squad ? { squad } : {}),
    managed: managed !== undefined,
    ...(managed ? { tunnelKey: tunnelKey(managed.token) } : {}),
    bridge,
    bridgeStatus: () => bridgeClient.status(),
    agent,
    reminders,
    watchers: { list: () => watchers.list(), remove: (id: string) => watchers.remove(id) },
    runs: runLogs,
    // Testing the connection costs tokens too, so it goes on the account as well
    testConnection: (provider) => testConnection(provider, { onUsage: (record) => usage.add(record.usage) }),
    listModels: (provider) => listRemoteModels(provider),
    chatgpt,
    skinPictures: new SkinPictures({ dir: path.join(dataDir, 'skins') }),
  })
  const want = config.panelAddress()
  const bound = await panel.listen(want.host, want.port)
  const shownHost = bound.host.includes(':') ? `[${bound.host}]` : bound.host
  info(`[panel] panel address: http://${shownHost}:${bound.port}/`)
  const pages = new PanelFiles()
  if (!pages.built()) info(`[panel] the panel's pages are not built (${pages.root} is missing): run pnpm build:panel in brain/; the API works meanwhile`)
  if (config.passwordGenerated && !managed) {
    info(`[panel] first start: generated the panel password: ${config.get().panel.password}`)
    info(`[panel] the password is saved in ${config.file} (panel.password); edit that file to change it`)
  } else if (config.passwordGenerated) {
    // What a brain the game server started prints goes to a log file others on the machine may read
    info(`[panel] first start: generated the panel password; it is panel.password in ${config.file}, and editing that file changes it`)
  } else {
    info(`[panel] the panel password is panel.password in ${config.file}`)
  }
  info(`[store] data directory: ${dataDir}`)
  if (!config.lineProvider('work') || !config.lineProvider('talk')) info('[llm] no model provider is configured yet: add one on the panel under Settings → Models')
  const b = config.bridgeSettings()
  if (b.token.length === 0 && b.tokenFile.length === 0) {
    info('[bridge] no bridge token file is configured yet, so the brain is not connecting to the game: set it on the panel under Settings, or with the AIPLAYER_BRIDGE_TOKEN_FILE environment variable')
  }

  // The mod learns the panel's address from the brain, which may have let the system pick the port
  if (managed) {
    bridgeClient.onReady(() => void managed.announceReady(bridge, config.get().bot.name, { host: bound.host, port: bound.port }))
  }

  bridgeClient.start()
  watchers.start()
  agent.start()

  // ── Shutdown ──
  let stopping = false
  const shutdown = (signal: string, code = 0): void => {
    if (stopping) return
    stopping = true
    info(`received ${signal}, shutting down`)
    const force = setTimeout(() => process.exit(1), 8000)
    force.unref()
    void (async () => {
      watchers.stop()
      await Promise.all([agent.stop(), planner.close(), firstPerson.close()])
      ownedIcons?.close?.()
      packdata.close?.()
      bridgeClient.stop()
      await panel.close()
      chatgpt.close()
      squad?.close()
      resumeFile.flush()
      chatLog.flush()
      process.exit(code)
    })()
  }
  leave = shutdown
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  managed?.onParentGone(() => shutdown('the end of standard input'))
  process.on('unhandledRejection', (reason) => {
    console.error('[main] unhandled rejection:', reason)
  })
}

main().catch((e) => {
  if (e instanceof ManagedStartError) {
    // Starting again would fail the same way: the exit code tells the parent so
    console.error(`[main] cannot start in managed mode: ${e.message}`)
    process.exit(EXIT_CONFIG)
  }
  console.error('[main] startup failed:', e instanceof Error ? (e.stack ?? e.message) : e)
  process.exit(1)
})
