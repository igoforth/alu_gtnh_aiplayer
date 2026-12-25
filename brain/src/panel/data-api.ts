// The data half of the panel: paging through the log, details of program runs, status (one entry per line: model,
// this turn; the routine and the body hang under the work line), and what is in a blueprint.
// The interface is in brain/panel/ (Next.js); this only provides data, whose shapes are in "The panel's data API" in
// docs/BRAIN_SPEC.md.
// Kept apart from server.ts so that the two sides collide less when changed in parallel: server.ts has only a few
// lines of routes pointing here.

import type { AgentState, AgentStatus, CompactNowResult } from '../agent/agent.ts'
import type { HelperOverview } from '../agent/helpers.ts'
import type { HelperRecord } from '../store/helpers.ts'
import type { LinkState } from '../agent/lines.ts'
import type { RoutineView } from '../agent/routine.ts'
import type { RunLogStore } from '../agent/run-log.ts'
import type { BridgeApi } from '../bridge/api.ts'
import type { TaskInfo } from '../bridge/protocol.ts'
import type { DesignWorkspace } from '../design/index.ts'
import type { FluidTable, GuideBook, GuideEntry, ItemTable, ItemTooltip, RecipeBook, TooltipTable } from '../packdata/index.ts'
import { buildMethod, methodLine, methodState } from '../tools/methods.ts'
import type { MethodAccess, MethodInput } from '../tools/methods.ts'
import { blueprintData } from '../tools/blueprint.ts'
import { dataWithLocalNames } from '../tools/format.ts'
import type { ActivityLog, ActivityRun } from '../store/activity-log.ts'
import { TodoRefused } from '../store/todo.ts'
import type { TodoApplied, TodoBy, TodoEdit, TodoItem } from '../store/todo.ts'
import { todoLine } from '../tools/todo.ts'
import type { LineName } from '../tools/index.ts'
import { errorText } from '../util.ts'
import { N_ } from '../i18n/index.ts'
import type { Translate } from '../i18n/index.ts'

/** Placeholders of a panel error. A list is joined with the request language's separator when the error is sent. */
export type PanelVars = Record<string, string | number | boolean | readonly string[]>

/**
 * How to answer on an error (server.ts passes one that throws its own HttpError).
 * `message` is an English key marked with N_, translated into the request's language when the answer is sent. A
 * `cause` (a lower layer's error) fills the key's {{error}}: a TextError by its own key, any other error as it reads.
 */
export type Reject = (status: number, code: string, message: string, vars?: PanelVars, cause?: unknown) => never

/** A message that is only its cause: the lower layer's error passed on as it is (see Reject). */
export const CAUSE_ONLY = '{{error}}'

export const LOG_PAGE_DEFAULT = 300
export const LOG_PAGE_MAX = 500
export const RUN_RECORDS_DEFAULT = 200
export const RUN_RECORDS_MAX = 1000
export const RUNS_LIST_MAX = 300

function whole(text: string | null, fallback: number, min: number, max: number): number {
  const n = Number(text ?? '')
  return text !== null && text !== '' && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback
}

/**
 * GET /api/log
 * - ?after=<id>&limit=: the newest limit entries among those with an id greater than after, in time order; more means
 *   there are entries between after and the first on this page that weren't given.
 * - ?before=<id>&limit=: the limit entries right before id, in time order (reading the daily files when memory
 *   doesn't reach); more means there are earlier ones.
 * Without parameters it is the newest 300. ids increase monotonically across restarts and can serve as cursors.
 */
export function logPage(log: ActivityLog, params: URLSearchParams): { entries: unknown[]; more: boolean } {
  const limit = whole(params.get('limit'), LOG_PAGE_DEFAULT, 1, LOG_PAGE_MAX)
  const before = params.get('before')
  if (before !== null && before !== '') return log.before(whole(before, 0, 0, Number.MAX_SAFE_INTEGER), limit)
  const after = whole(params.get('after'), 0, 0, Number.MAX_SAFE_INTEGER)
  const entries = log.recent(after, limit)
  return { entries, more: log.countAfter(after) > entries.length }
}

/** GET /api/runs?limit=: recent program runs (routines, run_program programs), newest first. */
export function runList(runs: RunLogStore | undefined, params: URLSearchParams): { runs: ActivityRun[] } {
  return { runs: runs ? runs.list(whole(params.get('limit'), 50, 1, RUNS_LIST_MAX)) : [] }
}

/**
 * GET /api/runs/records?file=<run.file>&after=<line number>&limit=: the details of one run, one entry per line (start
 * / call / log / end).
 * id=r3 can be given instead (takes the most recent run with this id).
 * next is the after of the next page; while a run is still going its file grows, and reading on from next gives what
 * was added.
 */
export function runRecords(runs: RunLogStore | undefined, params: URLSearchParams, reject: Reject): { file: string; total: number; next: number; records: unknown[] } {
  if (!runs) return reject(404, 'not_found', N_('This brain keeps no program run records'))
  const id = params.get('id') ?? ''
  const file = params.get('file') ?? (/^[a-z]\d+$/.test(id) ? runs.find(id) : undefined)
  if (!file) return reject(404, 'not_found', id ? N_('No run record has the id {{id}}') : N_('file (run.file in a log entry) or id (r3, p12) is required'), { id })
  const after = whole(params.get('after'), 0, 0, Number.MAX_SAFE_INTEGER)
  const { records, total } = runs.read(file, after, whole(params.get('limit'), RUN_RECORDS_DEFAULT, 1, RUN_RECORDS_MAX))
  if (total === 0) return reject(404, 'not_found', N_('No such run record (only the last 300 runs are kept)'))
  return { file, total, next: after + records.length, records }
}

/** How long a line's history is (the panel shows how far it is from compaction). */
export interface HistorySize {
  turns: number
  hasSummary: boolean
  /**
   * Roughly how large the context will be at this line's next model call (tokens), which is what gets compared with
   * threshold: the input tokens the API reported for the most recent model call (prompt and tool list included) plus
   * the change in history since; when the brain has just started and this line hasn't called the model yet, it is
   * "characters ÷ 3" of the history.
   */
  estimatedTokens: number
  /** Compact above this (this line's setting). */
  threshold: number
  /**
   * Which turns the handoff note at the start of the history replaced; absent when there is no note or old data
   * didn't record it.
   */
  summaryOf?: { from: number; to: number; turns: number; unknownBefore?: boolean }
}

/**
 * POST /api/history/compact {line, dryRun?}: writes a line's history into a handoff note now, ignoring the threshold
 * and replacing everything except the most recent stretch.
 * dryRun: true writes without storing (the history doesn't change), to see what it would write; this can be tried
 * while the line is running a turn. Without dryRun the line has to be stopped, and 409 is returned while it is
 * running a turn. It uses the line's own model and answers only once the model has finished writing (a minute or two
 * for a long history).
 */
export async function historyCompact(
  agent: { compactNow?(line: LineName, opts: { dryRun?: boolean }): Promise<CompactNowResult> },
  body: Record<string, unknown>,
  reject: Reject,
): Promise<unknown> {
  const line = body.line
  if (line !== 'talk' && line !== 'work') return reject(400, 'bad_request', N_('line must be talk or work'))
  if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') return reject(400, 'bad_request', N_('dryRun must be true or false'))
  if (!agent.compactNow) return reject(404, 'not_found', N_('This brain cannot compact history from the panel'))
  const res = await agent.compactNow(line, { dryRun: body.dryRun === true })
  if (!res.ok) return reject(res.reason === 'busy' ? 409 : 503, res.reason, res.message)
  const { ok: _ok, ...rest } = res
  return { line, dryRun: body.dryRun === true, ...rest }
}

export interface StatusDeps {
  agent: {
    /** The work line's status (the routine is there). */
    status(): AgentStatus
    /** What one line's model and turn look like right now. */
    state?(line: LineName): AgentState
    /** What is pending between the two lines: the answer the work line is waiting for, and the last message it sent. */
    linkState?(): LinkState
  }
  bridge: BridgeApi
  /** Whether the body is connected. */
  connected(): boolean
  botName(): string
  /** Which provider and model this line is configured to use now. */
  model(line: LineName): { provider: string; model: string; providerId: string; modelId: string } | undefined
  /** How long this line's history is. */
  history?(line: LineName): HistorySize | undefined
  /** Whether it is offline automatically right now (no real people and nothing to do, so it went offline by itself). */
  awayIdle?(): boolean
  /** Which server this instance is connected to (the name the owner gave it and the rules they wrote). */
  environment?(): { name: string; rules: string }
  /** The world the game server has loaded, as the body reported it. */
  world?(): { id: string; name?: string } | undefined
  /**
   * Helpers the talk line sent off: those thinking and those finished recently, and the model they use. Absent for a
   * brain without helpers.
   */
  helpers?(): HelperStatus
}

/**
 * The model helpers use: own means the owner chose it for them; otherwise it is the talk line's (null when no model
 * is configured at all).
 */
export type HelperModel = { provider: string; model: string; providerId: string; modelId: string; own: boolean } | null

/**
 * The helpers in GET /api/status and GET /api/helpers: those thinking (without the course), those finished recently
 * (without the course), how many there can be, how many steps each can take, and the model used.
 */
export type HelperStatus = HelperOverview & { model: HelperModel }

/**
 * What the routine looks like in the status: the structured fields, without recent calls and logs (those are in the
 * details endpoint).
 */
function routineState(view: RoutineView): Record<string, unknown> {
  const run = view.run
  return {
    id: view.id,
    name: view.name,
    status: view.status,
    startedAt: view.startedAt,
    ...(view.endedAt !== undefined ? { endedAt: view.endedAt } : {}),
    calls: view.calls,
    tasks: view.actions,
    errors: run?.errors ?? 0,
    ...(view.waits ? { waits: view.waits.count, waitedMs: view.waits.ms } : {}),
    ...(view.current ? { waiting: `${view.current.tool} ${view.current.input}`, waitingSince: view.current.since, ...(view.current.taskId ? { waitingTask: view.current.taskId } : {}) } : {}),
    ...(view.limitMs !== undefined ? { limitMs: view.limitMs } : {}),
    ...(view.ending !== undefined ? { ending: view.ending } : {}),
    ...(view.endingText !== undefined ? { endingText: view.endingText } : {}),
    ...(run?.file !== undefined ? { file: run.file } : {}),
  }
}

function taskState(task: TaskInfo): Record<string, unknown> {
  return {
    id: task.id,
    type: task.type,
    state: task.state,
    ...(task.progress ? { progress: task.progress } : {}),
    ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
    ...(task.createdAt !== undefined ? { createdAt: task.createdAt } : {}),
  }
}

const LINE_TITLE: Record<LineName, string> = { talk: N_('Talk line'), work: N_('Work line') }

/**
 * GET /api/status: one entry per line, always in the order talk, work. Each has its own model (idle / thinking /
 * running tools / API outage), its running turn, queued events, and how long its history is. There is only one
 * routine and one body (the task being done and those queued), which hang under the work line; the talk line's entry
 * doesn't have these keys.
 */
export async function panelStatus(deps: StatusDeps, now: number, t: Translate): Promise<unknown> {
  const status = deps.agent.status()
  const stateOf = (line: LineName): AgentState =>
    deps.agent.state?.(line) ?? { agent: line, model: { state: line === 'work' && status.busy ? 'tools' : 'idle' }, turn: null, pending: line === 'work' ? status.pending : 0, botOnline: status.botOnline }
  const work = stateOf('work')
  const routine = status.routine
  const body: { online: boolean | null; task: unknown; queue: unknown[]; error?: string; awayIdle?: true } = { online: work.botOnline ?? null, task: null, queue: [] }
  // Offline automatically: it went offline by itself, and comes back when a real person joins, a command is sent from
  // the panel or a reminder comes due
  if (deps.awayIdle?.() === true) body.awayIdle = true
  if (!deps.connected()) {
    body.online = false
    body.error = t(N_('Not connected to the body in the game'))
  } else {
    try {
      const tasks = await deps.bridge.taskList(deps.botName())
      body.task = tasks.active ? taskState(tasks.active) : null
      body.queue = (tasks.queue ?? []).map(taskState)
    } catch (e) {
      body.error = errorText(e)
    }
  }
  const line = (name: LineName, state: AgentState): Record<string, unknown> => {
    const history = deps.history?.(name)
    return {
      agent: name,
      name: deps.botName(),
      title: t(LINE_TITLE[name]),
      model: { ...state.model, ...(deps.model(name) ?? {}) },
      turn: state.turn,
      pending: state.pending,
      ...(history ? { history } : {}),
      // The handoff note being written in the background: which turns it covers, up to which turn the snapshot goes,
      // and when it started; null when there is none
      compacting: state.compacting ?? null,
    }
  }
  const links = deps.agent.linkState?.() ?? {}
  const helpers = deps.helpers?.()
  return {
    time: now,
    environment: deps.environment?.() ?? { name: '', rules: '' },
    world: deps.world?.() ?? null,
    // Helpers the talk line sent off (absent for a brain without helpers)
    ...(helpers ? { helpers } : {}),
    agents: [
      line('talk', stateOf('talk')),
      {
        ...line('work', work),
        // It asked a question and nobody has passed on an answer yet; the last message it sent to the talk line
        waitingAnswer: links.waiting ?? null,
        lastReport: links.lastReport ?? null,
        // Tasks it started whose end it hasn't seen (those a routine started are included). With no turn running but
        // this not empty (or a routine running), it is "still at work, waiting for its own task": as soon as the task
        // ends it is woken by itself to carry on
        ownTasks: status.trackedTasks,
        routine: routine && routine.status === 'running' ? routineState(routine) : null,
        lastRoutine: routine && routine.status !== 'running' ? routineState(routine) : null,
        body,
      },
    ],
  }
}

/**
 * GET /api/helpers/view?id=h3: the complete record of a helper (its task, the text written and tools called at each
 * step, what it handed back); up to now for one still thinking.
 */
export function helperView(agent: { helperView?(id: string): HelperRecord | undefined }, params: URLSearchParams, reject: Reject): HelperRecord {
  const id = (params.get('id') ?? '').trim()
  if (!/^h\d+$/.test(id)) return reject(400, 'bad_request', N_('id must look like h3'))
  const record = agent.helperView?.(id)
  if (!record) return reject(404, 'not_found', N_('No helper {{id}} (only the last 60 finished ones are kept)'), { id })
  return record
}

/**
 * POST /api/helpers/stop {id}: stops a helper that is thinking. What it has thought of so far is still handed back to
 * the talk line (noting that the owner stopped it on the panel).
 */
export function helperStop(agent: { stopHelper?(id: string): boolean }, body: Record<string, unknown>, reject: Reject): { stopped: boolean } {
  const id = typeof body.id === 'string' ? body.id.trim() : ''
  if (!/^h\d+$/.test(id)) return reject(400, 'bad_request', N_('id must look like h3'))
  if (!agent.stopHelper) return reject(404, 'not_found', N_('This brain has no helpers'))
  return { stopped: agent.stopHelper(id) }
}

/**
 * GET /api/blueprints/read?name=&draft=1&cells=1: what is in a blueprint (or draft), in the same shape as the data of
 * the library function read_blueprint.
 * By default only the size and material list; the blocks only with cells=1.
 */
export async function blueprintRead(deps: { bridge: BridgeApi; design: DesignWorkspace }, params: URLSearchParams, reject: Reject): Promise<unknown> {
  const name = (params.get('name') ?? '').trim()
  if (name.length === 0 || name.length > 80 || name.includes('..') || /[/\\]/.test(name)) return reject(400, 'bad_request', N_('The schematic name (without a path) is required'))
  const data = await blueprintData(deps, { name, draft: params.get('draft') === '1', cells: params.get('cells') === '1' })
  if ('content' in data) return reject(404, 'not_found', data.content)
  return dataWithLocalNames(data)
}

// ── The in-game guide (read-only; used by the panel's "Knowledge" page) ──

/** One page in the table of contents or in search results. */
interface GuidePageRef {
  /** The form that can be read directly: book:path. */
  path: string
  book: string
  title: string
  /** The language of the version given (zh_cn, en_us): Chinese when there is one. */
  lang: string
  /** The same path also has an English version (add english=1 when reading to get it). */
  english?: true
  /** The parent in the table of contents (also book:path); top pages don't have one. */
  parent?: string
}

function guidePageRef(guide: GuideBook, e: GuideEntry): GuidePageRef {
  const parent = guide.parentOf(e)
  return { path: e.ref, book: e.book, title: e.page.title, lang: e.page.lang, ...(e.english ? { english: true as const } : {}), ...(parent ? { parent: parent.ref } : {}) }
}

/**
 * GET /api/guide: which books there are. With book=… there is also pages: all pages of that book in table-of-contents
 * order (a parent first, siblings in the order of the book), each with its parent, from which the front end builds
 * the tree. available is false without this data.
 */
export function guideBooks(guide: GuideBook | undefined, params: URLSearchParams, reject: Reject): unknown {
  if (!guide) return { available: false, books: [] }
  const books = guide.books()
  const book = params.get('book')
  if (book === null) return { available: true, pages: guide.size, books }
  if (guide.entries(book).length === 0) return reject(404, 'not_found', N_('The guide has no book {{book}}'), { book })
  return { available: true, pages: guide.size, books, book, list: guide.entries(book).map((e) => guidePageRef(guide, e)) }
}

const GUIDE_HITS_DEFAULT = 30
const GUIDE_HITS_MAX = 100

/**
 * GET /api/guide/search?q=…&book=…&limit=…: finds pages by words (title, text after tags are turned into words, names
 * of the items described; every word has to be there). Title matches come first.
 */
export function guideSearch(guide: GuideBook | undefined, params: URLSearchParams, reject: Reject): unknown {
  if (!guide) return reject(404, 'not_found', N_('This brain has no in-game guide data'))
  const q = (params.get('q') ?? '').trim()
  if (q.length === 0) return reject(400, 'bad_request', N_('What to look for: q'))
  const book = params.get('book') ?? undefined
  const hits = guide.search(q, book !== undefined ? { book } : {})
  const limit = whole(params.get('limit'), GUIDE_HITS_DEFAULT, 1, GUIDE_HITS_MAX)
  return { q, ...(book !== undefined ? { book } : {}), matched: hits.length, hits: hits.slice(0, limit).map((h) => ({ ...guidePageRef(guide, h.entry), score: h.score, ...(h.snippet !== undefined ? { snippet: h.snippet } : {}) })) }
}

/**
 * GET /api/guide/page?path=book:path&english=1: reads a page. text is the text after tags are turned into words (the
 * same one read_guide gives the model: items become "name [id/meta]", recipe boxes, 3D scenes and images each become
 * a sentence saying what the game shows there, and links between pages are book:path); sections says at which
 * character each section starts.
 */
export function guidePage(guide: GuideBook | undefined, params: URLSearchParams, reject: Reject): unknown {
  if (!guide) return reject(404, 'not_found', N_('This brain has no in-game guide data'))
  const ref = (params.get('path') ?? '').trim()
  const entry = guide.get(ref)
  if (!entry) return reject(404, 'not_found', ref.length > 0 ? N_('The guide has no page {{page}}') : N_('Which page to read: path (book:path)'), { page: ref })
  const english = ['1', 'true'].includes(params.get('english') ?? '') && entry.english !== undefined
  const page = english ? entry.english! : entry.page
  const rendered = guide.render(entry, english)
  return {
    ...guidePageRef(guide, entry),
    title: page.title,
    lang: page.lang,
    ...(page.author !== undefined ? { author: page.author } : {}),
    ...(page.date !== undefined ? { date: page.date } : {}),
    // The items this page describes (as the page itself states)
    items: page.items,
    children: guide.childrenOf(entry).map((e) => guidePageRef(guide, e)),
    sections: rendered.sections,
    text: rendered.text,
  }
}

// ── Item tooltips (read-only) ──

const TOOLTIPS_PER_REQUEST = 200

/**
 * GET /api/items/tooltips?q=<id/meta separated by commas, at most 200>: the tooltips of these items (the lines
 * players see when hovering over them).
 * Only those that have one are returned. tip is with no key held; shift and ctrl are other versions that **replace**
 * it while that key is held, not appended after it.
 * Lines that are only interface hints have been removed (as the model sees it, see UI_ONLY_LINES in
 * packdata/tooltips.ts). available is false without this data.
 */
export function itemTooltips(tooltips: TooltipTable | undefined, params: URLSearchParams): { available: boolean; tooltips: Record<string, ItemTooltip> } {
  const out: Record<string, ItemTooltip> = {}
  if (!tooltips) return { available: false, tooltips: out }
  for (const key of (params.get('q') ?? '').split(',').slice(0, TOOLTIPS_PER_REQUEST)) {
    const slash = key.lastIndexOf('/')
    const id = (slash > 0 ? key.slice(0, slash) : key).trim()
    const meta = slash > 0 ? Number(key.slice(slash + 1)) : 0
    if (id.length === 0 || id.length > 200 || !Number.isInteger(meta)) continue
    const found = tooltips.get(id, meta)
    if (found) out[`${id}/${meta}`] = found
  }
  return { available: true, tooltips: out }
}

// ── Base methods ──

/** The local packdata needed to check an entry (recipe book, item table, fluid table). */
export interface MethodsEnv {
  book?: RecipeBook | undefined
  items?: ItemTable | undefined
  fluids?: FluidTable | undefined
}

/**
 * GET /api/methods: base methods, what the squad has recorded about its base in the loaded world: how it makes things
 * (taught by the owner or decided by the bot itself), its locations and its setups. All entries, each with line: one line for people to read (the same as it sees with base_methods, with
 * the recipes of specific items matched back to their current numbers). available is false without this store.
 */
export function methodsList(methods: MethodAccess | undefined, env: MethodsEnv): unknown {
  if (!methods) return { available: false, total: 0, counts: { part: 0, ready: 0, same: 0, order: 0, thing: 0, machine: 0, location: 0, setup: 0 }, entries: [] }
  const entries = methods.list()
  const counts = { part: 0, ready: 0, same: 0, order: 0, thing: 0, machine: 0, location: 0, setup: 0 }
  for (const m of entries) counts[m.kind]++
  return { available: true, total: entries.length, counts, entries: entries.map((m) => ({ ...m, ...methodState(m, env), line: methodLine(m, env) })) }
}

/**
 * PUT /api/methods: records an entry or changes one (one with the same key is replaced). The body is the same as the
 * arguments of the set_base_method tool:
 * part + way (+ from, material), id / fluid + recipe, order, machine + does (+ feed, collect, keep), location + at +
 * dim + what (+ to), setup + text, and why on top of that. A location written here needs its dim.
 * What is written on the panel counts as set by the owner (by is owner when absent). The checks are the same as the
 * tool's: whether the name of the method is known, and whether the recipe can make the thing.
 */
export function methodsPut(methods: MethodAccess | undefined, body: Record<string, unknown>, env: MethodsEnv, now: number, reject: Reject): unknown {
  if (!methods) return reject(503, 'unavailable', N_('This brain has no "base methods" store'))
  const built = buildMethod({ ...(body as MethodInput), by: body.by === 'self' ? 'self' : 'owner' }, { ...env, now })
  if ('error' in built) return reject(400, 'bad_request', built.error)
  const replaced = methods.get(built.entry.key)
  try {
    methods.set(built.entry)
  } catch (e) {
    return reject(400, 'bad_request', CAUSE_ONLY, undefined, e)
  }
  return { entry: { ...built.entry, ...methodState(built.entry, env), line: methodLine(built.entry, env) }, replaced: replaced !== undefined }
}

/** DELETE /api/methods { key }: deletes an entry. */
export function methodsDelete(methods: MethodAccess | undefined, body: Record<string, unknown>, reject: Reject): unknown {
  if (!methods) return reject(503, 'unavailable', N_('This brain has no "base methods" store'))
  return { removed: typeof body.key === 'string' && methods.remove(body.key) }
}

// ── To-do list (store/todo.ts) ──

/** The side the panel uses: the same store as the todo tool's. */
export interface TodoPanelAccess {
  list(): TodoItem[]
  apply(edit: TodoEdit, by: TodoBy, now: number): TodoApplied
}

function todoCounts(items: readonly TodoItem[]): { open: number; waiting: number; done: number } {
  return { open: items.filter((i) => i.state === 'open').length, waiting: items.filter((i) => i.state === 'waiting').length, done: items.filter((i) => i.state === 'done').length }
}

/** Adds line to each item: the line the model sees in the list. */
function todoView(items: readonly TodoItem[], now: number): unknown[] {
  return items.map((i) => ({ ...i, line: todoLine(i, now) }))
}

/** GET /api/todo: the whole list (by number), and how many items are in each state. */
export function todoList(todo: TodoPanelAccess | undefined, now: number): unknown {
  if (!todo) return { available: false, counts: { open: 0, waiting: 0, done: 0 }, items: [] }
  const items = todo.list()
  return { available: true, counts: todoCounts(items), items: todoView(items, now) }
}

/**
 * POST /api/todo: the owner adds or changes items on the panel (by is owner). The body is the same as the todo tool's
 * arguments:
 * { add?: [{ text, note? }], change?: [{ id, text?, note?, state?, waitingFor?, remove? }] }. If anything is wrong
 * nothing is done at all, and the 400 says exactly what.
 */
export function todoEdit(todo: TodoPanelAccess | undefined, body: Record<string, unknown>, now: number, reject: Reject): unknown {
  if (!todo) return reject(503, 'unavailable', N_('This brain has no todo list'))
  const add = body.add ?? []
  const change = body.change ?? []
  if (!Array.isArray(add) || !add.every((a) => typeof a === 'object' && a !== null && typeof (a as { text?: unknown }).text === 'string' && ['string', 'undefined'].includes(typeof (a as { note?: unknown }).note))) {
    return reject(400, 'bad_request', 'add is a list of { text, note? } (strings).')
  }
  const states = ['open', 'waiting', 'done', undefined]
  const okChange = (c: unknown): boolean => {
    if (typeof c !== 'object' || c === null) return false
    const r = c as Record<string, unknown>
    return (
      typeof r.id === 'number' &&
      Number.isInteger(r.id) &&
      ['text', 'note', 'waitingFor'].every((k) => r[k] === undefined || typeof r[k] === 'string') &&
      states.includes(r.state as string | undefined) &&
      (r.remove === undefined || typeof r.remove === 'boolean')
    )
  }
  if (!Array.isArray(change) || !change.every(okChange)) {
    return reject(400, 'bad_request', 'change is a list of { id, text?, note?, state?: "open" | "waiting" | "done", waitingFor?, remove? }.')
  }
  if (add.length === 0 && change.length === 0) return reject(400, 'bad_request', 'Nothing to do: give add or change.')
  try {
    const res = todo.apply({ add: add as TodoEdit['add'], change: change as TodoEdit['change'] }, 'owner', now)
    return { ...res, counts: todoCounts(res.items), items: todoView(res.items, now) }
  } catch (e) {
    if (e instanceof TodoRefused) return reject(400, 'bad_request', e.problems.join(' '))
    return reject(400, 'bad_request', CAUSE_ONLY, undefined, e)
  }
}

/** DELETE /api/todo { id }: deletes an item. */
export function todoDelete(todo: TodoPanelAccess | undefined, body: Record<string, unknown>, now: number, reject: Reject): unknown {
  if (!todo) return reject(503, 'unavailable', N_('This brain has no todo list'))
  if (typeof body.id !== 'number' || !todo.list().some((i) => i.id === body.id)) return { removed: false }
  todo.apply({ change: [{ id: body.id, remove: true }] }, 'owner', now)
  return { removed: true }
}
