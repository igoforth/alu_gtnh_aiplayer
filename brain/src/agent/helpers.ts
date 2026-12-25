// Helpers (the owner calls them "lookup brains"): parts of its mind the talk line sends off to think about one thing.
//
// - Only the talk line can send them (start_helper). The work line can't, and helpers can't send further ones: there
//   is a single level. At most HELPERS_MAX (3) at a time.
// - Each has a completely fresh context: its own system prompt (prompts/<language>/helper.md, plus her memory, the
//   base methods and the manuals' table of contents, all read-only), the helper tool list (HELPER_TOOLS in
//   tools/index.ts: it looks things up and changes nothing, also inside run_program, which is where blueprints are
//   drafted too), and the task the talk line wrote. Its history isn't compacted (it is short-lived); when the context
//   gets too long it ends and says so.
// - Recording is left to the talk line: it has no memory, to-do list, manual, base method or reminder tools, and none
//   for speaking, handing over jobs, moving the body, or publishing or deleting drafts. Calling these by name anyway
//   doesn't run them, and it is told so (otherLine in tools/index.ts).
// - The step in which it calls no tool and only writes text is its last: that text goes back to the talk line
//   verbatim with the task, the steps and the duration (one helper event, which wakes the talk line).
//   At the step limit it gets one more chance, without tools, to write its reply; when it is stopped, fails, has too
//   long a context or the daily tokens run out, the last text it wrote is handed back with how it ended.
//   These are internal words and don't enter the game chat.
// - Every step goes into the activity log in the format of the two lines (same kind, agent: 'helper', helper: 'h3',
//   step; the purpose of model_call is helper), and usage goes on the same account (the daily token limit covers both
//   lines and the helpers together).
// - On disk (store/helpers.ts): those still thinking are written once per step; a brain restart ends them, and after
//   the start the talk line is told which ones hadn't finished (woken once).
//   The whole course of a finished one is saved for the panel to show and for helper_status to look through.
//
// Calling the model, running tools and logging use the same set as the two lines: runTool, modelToolSpecs,
// RunRecorder, modelCallText and the format of log entries.
// The loop of a turn is its own: the one for the two lines (agent.ts) is entangled with history, compaction, halting,
// the event queue and routines, none of which a helper needs.

import type { BridgeApi } from '../bridge/api.ts'
import type { DesignWorkspace } from '../design/index.ts'
import { LlmError, keepLatestImages, textOf } from '../llm/index.ts'
import type { GenerateRequest, GenerateResult, LlmClient, Message, ToolResultPart, UserPart } from '../llm/index.ts'
import type { PackData } from '../packdata/index.ts'
import type { PlannerWorkspace } from '../planner/workspace.ts'
import type { FirstPersonRenderer } from '../vision/renderer.ts'
import type { MemoryLine } from '../store/memory.ts'
import type { ActivityInput, ActivityLog, ActivityModelCall } from '../store/activity-log.ts'
import type { FeedbackStore, FeedbackToolCall } from '../store/feedback.ts'
import type { HelperRecord, HelperState, HelperStep, HelperStore, HelperSummary } from '../store/helpers.ts'
import { _, t } from '../i18n/agent.ts'
import { clip, compactJson } from '../tools/format.ts'
import { requestTokens, windowLimits } from './window.ts'
import type { WindowLimits } from './window.ts'
import { HELPERS_MAX, HELPER_TOOLS, LEGACY_TOOLS, QUERY_TOOLS, noSuchToolInProgram, lineToolSpecs, callAsRun, runTool } from '../tools/index.ts'
import type { ChatLogAccess, HelperAccess, LineName, ManualAccess, MemoryAccess, ProgramToolResult, QuestProgressCache, ReminderAccess, SurroundingsCache, ToolContext, ToolResult } from '../tools/index.ts'
import type { MethodAccess } from '../tools/methods.ts'
import { LIVE_IMAGES_MAX, inputTransformationsText, modelCallText } from './agent.ts'
import type { AgentSettings } from './agent.ts'
import { buildSnapshot } from './context.ts'
import { HELPER_END_WORD, modelCallsText, sentences, spentText } from './events.ts'
import type { AgentEvent, HelperEnd } from './events.ts'
import { buildHelperPrompt } from './prompt.ts'
import { RunRecorder } from './run-log.ts'
import type { RunLogStore } from './run-log.ts'
import { errorText, firstLine } from '../util.ts'

export { HELPERS_MAX }

/** The event for a finished helper (the one handed to the talk line). */
export type HelperEvent = Extract<AgentEvent, { type: 'helper' }>

export interface HelpersDeps {
  /**
   * The talk line's settings: the name, this server, the daily token limit and the size limit for a single tool
   * result all follow it.
   */
  settings(): AgentSettings
  /** How many steps each helper may take at most (helperMaxSteps in the settings). */
  maxSteps(): number
  /** The model helpers use. When the owner hasn't chosen one for them, the layer above provides the talk line's. */
  model: { llm(): LlmClient | undefined; name?(): string | undefined; canSee?(): boolean; window?(): { contextWindow?: number | undefined; maxOutputTokens?: number | undefined } }
  bridge: BridgeApi
  memory: MemoryAccess & { lines(): MemoryLine[] }
  manuals: ManualAccess
  /**
   * Needed by the tool context (its list has no tool for setting reminders, and calling one by name doesn't run it).
   */
  reminders: ReminderAccess
  packdata?: PackData
  design?: DesignWorkspace
  planner?: PlannerWorkspace
  firstPerson?: Pick<FirstPersonRenderer, 'render'>
  methods?: MethodAccess
  feedback?: FeedbackStore
  versions?(): { brain: string; mod?: string }
  chatLog?: ChatLogAccess
  log: ActivityLog
  runLogs?: RunLogStore
  pictures?: { save(bytes: Buffer, blocks?: unknown, mediaType?: 'image/png' | 'image/jpeg'): string }
  /** Short-lived caches of quest book progress and nearby machines: shared with the two lines. */
  caches: { questProgress: QuestProgressCache; surroundings: SurroundingsCache }
  /** Tokens used so far today (both lines and helpers together). */
  todayTokens(): number
  /** The text worker_status gives (agent/lines.ts). */
  workerStatus?(detail: boolean): Promise<string>
  /** Number for a run_program program (p12): counted on together with the two lines, so none repeats. */
  nextProgramId(): string
  /** A helper has finished: hand it to the line that sent it (waking it). */
  deliver(ev: HelperEvent): void
  /** How long the talk line's ask waits for what a helper hands back before leaving it to think on. */
  askWaitMs?(): number
  /** Storage on disk; without it everything stays in memory (tests, or no data directory). */
  store?: HelperStore
  /** Whose quest book progress is looked up by default. */
  defaultPlayer?(): string | undefined
  now?(): number
}

/** One that is thinking. */
interface Running {
  record: HelperRecord
  abort: AbortController
  /** Who stopped it (a sentence for people to read); undefined when it wasn't stopped. */
  stopping?: string
  /** The brain is stopping: it hasn't finished and isn't handed back; the talk line is told after the next start. */
  closing: boolean
  /** When the step being thought through started. */
  thinkingSince?: number
  /** When the most recent step was (saved, so that after a restart it can be said how long it had been thinking). */
  updatedAt: number
  /** The log entries of this helper: each carries agent: 'helper' and its number. */
  log: Pick<ActivityLog, 'add' | 'update'>
  ctx?: ToolContext
  programRun?: RunRecorder
  programCalls: number
  /** The last few tool calls (attached when it writes a feedback book entry). */
  trace: FeedbackToolCall[]
  done: Promise<void>
  /**
   * The ask that sent it is still waiting: what it hands back goes into that tool result instead of an event.
   */
  waited?: { ended?: HelperEvent }
}

/**
 * One that is thinking, as the panel and the talk line see it: its record (without the course) plus what it is doing
 * right now.
 */
export interface HelperNow extends HelperSummary {
  /** When the step being thought through started; absent while a tool is running. */
  thinkingSince?: number
  /** The tool called most recently (name). */
  lastTool?: string
}

export interface HelperOverview {
  max: number
  maxSteps: number
  running: HelperNow[]
  recent: HelperSummary[]
}

/**
 * How much of each tool result and its arguments is kept in the course of a finished record (for the panel; the
 * activity log has its own copy of the full text, also with a limit).
 */
const RESULT_KEPT = 8000
const INPUT_KEPT = 2000
const TRACE_KEPT = 8
/** How many finished ones are kept in memory when there is no storage on disk. */
const RECENT_IN_MEMORY = 20
/** How many recently finished ones helper_status lists without an id. */
const RECENT_LISTED = 5
/** How long to wait at most for them to wrap up when the brain is stopping. */
const CLOSE_WAIT_MS = 3000
/** How long ask waits by default: long enough for a few lookups and a sum, short enough to keep the talk line answering. */
export const ASK_WAIT_MS = 90_000

const END_EN: Record<HelperEnd, string> = {
  done: 'finished',
  limit: 'reached its step limit',
  stopped: 'was stopped',
  failed: 'stopped on a model error',
  context: 'ran out of context',
  budget: 'stopped: the daily token limit was reached',
  interrupted: 'was cut off by a brain restart',
}

const FULL_NOTE = (): string =>
  _('[System] Your context is nearly full. Tools cannot be called in this step (any you call will not run). What you write in this step is handed back to the line that sent you as it is: what you have found and thought so far, and what you have not finished looking into.')

const FINAL_NOTE = (steps: number): string =>
  _('[System] You have reached the {{steps}}-step limit. Tools cannot be called in this step (any you call will not run). What you write in this step is handed back to the line that sent you as it is: what you have found and thought so far, and what you have not finished looking into.', { steps })

export class Helpers {
  /** The limits helpers run with: the configured ones, held to what their model's context window allows. */
  private limits(): WindowLimits {
    const window = this.deps.model.window?.() ?? {}
    const settings = this.deps.settings()
    return windowLimits(window.contextWindow, settings, window.maxOutputTokens)
  }

  private readonly deps: HelpersDeps
  private readonly running = new Map<string, Running>()
  private nextId: number
  /** Those that were thinking and hadn't finished before the brain restarted (the talk line is told in start). */
  private lost: HelperState['running']
  /** Finished ones are kept here when there is no storage on disk. */
  private recent: HelperRecord[] = []
  private closed = false

  constructor(deps: HelpersDeps) {
    this.deps = deps
    const saved = deps.store?.state() ?? { nextId: 1, running: [] }
    this.nextId = saved.nextId
    this.lost = saved.running
    // The panel shows that they didn't finish: when the brain stopped normally, a copy was already saved (with the
    // steps they had got through); after a hard kill there are only the fields that were on disk
    for (const r of this.lost) {
      const kept = deps.store?.get(r.id)
      if (kept && kept.status !== 'running') continue
      deps.store?.saveRecord({ id: r.id, task: r.task, status: 'interrupted', startedAt: r.startedAt, ...(r.updatedAt !== undefined ? { endedAt: r.updatedAt } : {}), steps: r.steps, maxSteps: deps.maxSteps(), note: _('It had not finished when the brain restarted; everything it had thought of is lost.'), usage: { inputTokens: 0, outputTokens: 0 }, transcript: kept?.transcript ?? [] })
    }
    this.persist()
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  // ── Public interface ──

  /**
   * Starts working: tells the talk line about those that hadn't finished before the restart (waking it once for all
   * of them).
   */
  start(): void {
    const lost = this.lost.splice(0)
    for (const r of lost) {
      this.deps.deliver({
        type: 'helper',
        time: this.now(),
        id: r.id,
        task: r.task,
        status: 'interrupted',
        steps: r.steps,
        ms: Math.max(0, (r.updatedAt ?? r.startedAt) - r.startedAt),
        text: '',
        note: _('Send out a new one if you still need it.'),
        ...(r.from === 'work' ? { line: 'work' as const } : {}),
      })
    }
  }

  /**
   * The brain is stopping: stops those thinking (they haven't finished; the talk line is told after the next start)
   * and waits for them to wrap up.
   */
  async close(): Promise<void> {
    this.closed = true
    const all = [...this.running.values()]
    for (const r of all) {
      r.closing = true
      r.abort.abort()
    }
    let giveUp: NodeJS.Timeout | undefined
    await Promise.race([Promise.all(all.map((r) => r.done)), new Promise<void>((resolve) => (giveUp = setTimeout(resolve, CLOSE_WAIT_MS)))])
    clearTimeout(giveUp)
    this.persist()
  }

  /** Whether any is thinking (automatic logout looks at this: it stays online if so). */
  busy(): boolean {
    return this.running.size > 0
  }

  /** The interface the talk line's tools need. */
  access(line: LineName): HelperAccess {
    return { start: (task) => this.dispatch(task, line).text, ask: (question, signal) => this.ask(question, signal), status: (id, stop) => this.statusText(id, stop, line) }
  }

  /** Stops one. why is a sentence for people to read (who stopped it). Returns false when it isn't thinking. */
  stop(id: string, why: string): boolean {
    const r = this.running.get(id)
    if (!r || r.abort.signal.aborted) return false
    r.stopping = why
    r.abort.abort()
    return true
  }

  /**
   * Stops all that are thinking (the owner clicked "stop everything" on the panel). Returns which ones were stopped;
   * what they have thought of so far is still handed back to the talk line, with why.
   */
  stopAll(why: string): string[] {
    return [...this.running.keys()].filter((id) => this.stop(id, why))
  }

  /** Those thinking and those finished recently (the panel's list; without the course). */
  overview(limit = 20): HelperOverview {
    return { max: HELPERS_MAX, maxSteps: this.deps.maxSteps(), running: [...this.running.values()].map((r) => this.nowView(r)), recent: this.ended(limit) }
  }

  /** The complete record of one (up to now, for one still thinking). */
  view(id: string): (HelperRecord & { thinkingSince?: number }) | undefined {
    const r = this.running.get(id)
    if (r) return { ...structuredClone(r.record), ...(r.thinkingSince !== undefined ? { thinkingSince: r.thinkingSince } : {}) }
    return this.deps.store?.get(id) ?? this.recent.find((x) => x.id === id)
  }

  /** Waits until all that are thinking have finished (for tests). */
  async whenIdle(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running.values()].map((r) => r.done))
  }

  /** The lines about helpers in the talk line's "current state" each turn; an empty string when none is thinking. */
  stateLines(now: number, line: LineName): string {
    const mine = [...this.running.values()].filter((r) => sender(r.record) === line && !r.waited)
    if (mine.length === 0) return ''
    const lines = [_('Helpers (the ones you sent out to think things through; at most {{max}} think at once, and what each hands back when it is done wakes you):', { max: HELPERS_MAX })]
    for (const r of mine) {
      const rec = r.record
      const doing =
        r.thinkingSince !== undefined
          ? _('thinking about step {{step}}', { step: rec.steps + 1 })
          : rec.steps === 0
            ? _('just sent out')
            : rec.steps === 1
              ? _('1 step done, looking things up')
              : _('{{steps}} steps done, looking things up', { steps: rec.steps })
      lines.push(`  ${_('{{id}}: {{doing}} ({{max}}-step limit), {{spent}} so far: "{{task}}"', { id: rec.id, doing, max: rec.maxSteps, spent: spentText(now - rec.startedAt), task: firstLine(rec.task, 60) })}`)
    }
    return lines.join('\n')
  }

  // ── Sending off ──

  /**
   * Sends one off. asked: the talk line's ask waits for it, so it doesn't take one of the places of those thinking in
   * the background.
   */
  private dispatch(task: string, line: LineName, asked = false): { text: string; running?: Running } {
    if (this.closed) return { text: 'Not started: the brain is shutting down.' }
    const now = this.now()
    const background = [...this.running.values()].filter((r) => !r.waited)
    if (!asked && background.length >= HELPERS_MAX) {
      const list = background.map((r) => `- ${this.briefEn(r, now)}`)
      return { text: `Not started: ${HELPERS_MAX} helpers are already thinking, the most there can be at once:\n${list.join('\n')}\nWhen one ends, what it found comes to the line that sent it. helper_status with an id and stop: true stops one.` }
    }
    const llm = this.deps.model.llm()
    if (!llm) return { text: 'Not started: there is no model for helpers to think with (none is chosen for them, nor for the talk line).' }
    const id = `h${this.nextId++}`
    const model = this.deps.model.name?.()
    const record: HelperRecord = { id, task, ...(line === 'work' ? { from: 'work' as const } : {}), ...(asked ? { asked: true as const } : {}), status: 'running', startedAt: now, steps: 0, maxSteps: this.deps.maxSteps(), ...(model ? { model } : {}), usage: { inputTokens: 0, outputTokens: 0 }, transcript: [] }
    const r: Running = {
      record,
      abort: new AbortController(),
      closing: false,
      updatedAt: now,
      log: {
        add: (entry) => this.deps.log.add({ ...entry, agent: 'helper', helper: id }),
        update: (entryId, patch, opts) => this.deps.log.update(entryId, patch, opts),
      },
      programCalls: 0,
      trace: [],
      done: Promise.resolve(),
      ...(asked ? { waited: {} } : {}),
    }
    this.running.set(id, r)
    this.persist()
    r.log.add({ kind: 'turn', text: model ? _('Helper {{id}} started ({{model}}): {{task}}', { id, model, task: firstLine(task, 100) }) : _('Helper {{id}} started: {{task}}', { id, task: firstLine(task, 100) }), detail: task })
    r.done = this.run(r, llm).catch((e: unknown) => {
      // Getting here is a fault in the program itself: log it, and still hand back (what it had thought of must not
      // vanish silently)
      r.log.add({ kind: 'error', text: _('Helper {{id}} hit an internal error: {{error}}', { id, error: e instanceof Error ? (e.stack ?? e.message) : String(e) }) })
      if (this.running.get(id) === r && r.record.status === 'running') {
        this.finish(r, 'failed', this.lastText(r), sentences(_('The program hit an internal error: {{error}}.', { error: errorText(e) }), this.lastText(r) ? _('Below is the last thing it wrote before the error.') : ''))
      }
    })
    const count = [...this.running.values()].filter((x) => !x.waited).length
    return { running: r, text: `Helper ${id} is thinking about it now (at most ${record.maxSteps} steps). There is nothing to wait for: when it ends, what it wrote last comes to you whole, as an event that wakes you. ${count} of ${HELPERS_MAX} helpers are thinking now.` }
  }

  /**
   * The talk line's ask: sends a helper off with the question and waits for what it hands back, which becomes the
   * tool result. When the wait runs out or the turn is interrupted, the helper thinks on and hands back with an event
   * like any other.
   */
  private async ask(question: string, signal?: AbortSignal): Promise<string> {
    const sent = this.dispatch(question, 'talk', true)
    const r = sent.running
    if (!r) return sent.text
    const waited = r.waited!
    const id = r.record.id
    const waitMs = this.deps.askWaitMs?.() ?? ASK_WAIT_MS
    let timer: NodeJS.Timeout | undefined
    let onAbort: (() => void) | undefined
    const gaveUp = await Promise.race([
      r.done.then(() => undefined),
      new Promise<string>((resolve) => (timer = setTimeout(() => resolve(`it has not finished after ${Math.round(waitMs / 1000)} s`), waitMs))),
      new Promise<string>((resolve) => {
        if (!signal) return
        onAbort = () => resolve('your turn was interrupted')
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
    const ended = waited.ended
    if (ended) return askedText(ended)
    // Still thinking (or the brain is stopping): from here on it is one of those thinking in the background
    delete r.waited
    if (this.closed) return `Helper ${id} was looking into it when the brain began shutting down; it did not finish.`
    return `No answer yet: ${gaveUp ?? 'it is still thinking'}. Helper ${id} goes on with it (${r.record.steps} of at most ${r.record.maxSteps} steps so far), and what it hands back comes to you as an event that wakes you. Until then you do not have the answer: say so if someone is waiting, and do not guess it. helper_status with id "${id}" shows how far it is.`
  }

  // ── One helper, from start to finish ──

  private async run(r: Running, llm: LlmClient): Promise<void> {
    const settings = this.deps.settings()
    const rec = r.record
    const canSee = this.deps.model.canSee?.() === true
    const system = buildHelperPrompt({
      botName: settings.botName,
      steps: rec.maxSteps,
      memory: this.deps.memory.lines(),
      manuals: this.deps.manuals.list(),
      ...(this.deps.packdata?.guide ? { guide: { pages: this.deps.packdata.guide.size } } : {}),
      ...(settings.environment ? { environment: settings.environment } : {}),
      ...(this.deps.methods ? { methods: this.deps.methods.list() } : {}),
    })
    const lineSpecs = lineToolSpecs(HELPER_TOOLS, { canSee, line: 'helper', foundBy: llm.loadsFoundTools ? 'reference' : 'call' })
    const tools = lineSpecs.tools
    const deferredTools = llm.loadsFoundTools ? lineSpecs.deferred : []
    const ctx = this.toolContext(r, settings.botName, canSee)
    r.ctx = ctx
    // Where the body is, who is online and what time it is at the moment of sending: useful for designing and for
    // finding things (what couldn't be obtained is stated in it)
    const snapshot = await buildSnapshot(this.deps.bridge, settings.botName, [], this.now()).then(
      (s) => s.text,
      (e: unknown) => _('Could not get it: {{error}}', { error: errorText(e) }),
    )
    const opening =
      sender(rec) === 'work'
        ? _('[Your task] (written by the work line)\n{{task}}\n\n[Current state] (when you were sent out)\n{{state}}', { task: rec.task, state: snapshot })
        : _('[Your task] (written by the talk line)\n{{task}}\n\n[Current state] (when you were sent out)\n{{state}}', { task: rec.task, state: snapshot })
    const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: opening }] }]
    const signal = r.abort.signal
    let lastText = ''

    for (;;) {
      if (signal.aborted) return this.finish(r, 'stopped', lastText)
      const limit = this.deps.settings().dailyTokenLimit
      if (limit > 0 && this.deps.todayTokens() >= limit) {
        return this.finish(r, 'budget', lastText, sentences(_("Today's model usage reached its limit ({{limit}} tokens, the two lines and the helpers together); it stopped at step {{step}}.", { limit, step: rec.steps }), lastText ? _('Below is the last thing it wrote before that.') : ''))
      }
      // The limit is reached: one more chance, without tools, to write up what it has so far as its reply
      // A helper's history is not compacted: when the next request would no longer fit its model's context window, it
      // writes up what it has, as at the step limit
      const requestMax = this.limits().requestMax
      const full = rec.steps > 0 && requestMax !== undefined && requestTokens({ system, tools, messages }) > requestMax
      const final = rec.steps >= rec.maxSteps || full
      if (final) {
        const last = messages[messages.length - 1]
        if (last && last.role === 'user') last.content.push({ type: 'text', text: full ? FULL_NOTE() : FINAL_NOTE(rec.maxSteps) })
      }
      let result: GenerateResult
      try {
        result = await this.callModel(r, llm, { system, messages: keepLatestImages(messages, LIVE_IMAGES_MAX), tools, ...(deferredTools.length > 0 ? { deferredTools } : {}), signal }, rec.steps + 1, final)
      } catch (e) {
        if (signal.aborted) return this.finish(r, 'stopped', lastText)
        const before = lastText ? _('Below is the last thing it wrote before that.') : ''
        if (final) return this.finish(r, 'limit', lastText, sentences(_('It reached the {{max}}-step limit for each helper, and the model call meant to have it write what it hands back failed ({{error}}).', { max: rec.maxSteps, error: llmErrorText(e) }), before))
        if (e instanceof LlmError && e.kind === 'context_length') {
          return this.finish(r, 'context', lastText, sentences(_('The model interface said the context was too long (at step {{step}}); helpers do not compact their history, so it stopped here.', { step: rec.steps + 1 }), before))
        }
        return this.finish(r, 'failed', lastText, sentences(_('The model interface failed ({{error}}); it stopped at step {{step}}.', { error: llmErrorText(e), step: rec.steps + 1 }), lastText ? _('Below is the last thing it wrote before the error.') : ''))
      }
      rec.steps++
      r.updatedAt = this.now()
      const step = rec.transcript[rec.transcript.length - 1]!
      messages.push(result.message)
      const text = textOf(result.message.content).trim()
      if (text.length > 0) {
        step.text = text
        lastText = text
        r.log.add({ kind: 'model_text', step: rec.steps, text })
      }
      const calls = result.message.content.filter((p) => p.type === 'tool_call')
      if (final) {
        const ignored = calls.length === 0 ? '' : calls.length === 1 ? _('It also wanted to call 1 tool in this step; that call was not run.') : _('It also wanted to call {{count}} tools in this step; they were not run.', { count: calls.length })
        const limitNote = full
          ? _("Its context was nearly full ({{steps}} steps in), so it wrote this without calling more tools.", { steps: rec.steps })
          : text.length > 0
            ? _('It reached the {{max}}-step limit for each helper; this is what it wrote in the step at the limit, when it could no longer call tools.', { max: rec.maxSteps })
            : _('It reached the {{max}}-step limit for each helper; it wrote nothing in the step at the limit, so below is the last thing it wrote before that.', { max: rec.maxSteps })
        return this.finish(r, full ? 'context' : 'limit', text.length > 0 ? text : lastText, sentences(limitNote, ignored))
      }
      if (calls.length === 0) return this.finish(r, 'done', text)

      const results: UserPart[] = []
      for (const made of calls) {
        // A call through use_tool is logged and traced as the call it stands for, with the input as it is run
        const actual = made.invalid ? made : callAsRun(HELPER_TOOLS, made.name, made.input)
        const call = { ...made, name: actual.name, input: actual.input }
        const argsLine = compactJson(call.invalid ? call.invalid.raw : call.input, 160)
        const callEntry: ActivityInput = { kind: 'tool_call', step: rec.steps, source: 'model', who: call.name, text: argsLine }
        if (call.invalid) callEntry.detail = call.invalid.raw
        else if (argsLine.endsWith('…')) callEntry.detail = JSON.stringify(call.input, null, 2)
        r.log.add(callEntry)
        const started = performance.now()
        let res: ToolResult
        if (signal.aborted) {
          res = { content: 'Not executed: you were stopped before this call ran.', isError: true }
        } else if (result.stopReason === 'max_tokens') {
          res = { content: 'Not executed: your reply was cut off by the output length limit, so these arguments may be incomplete. Call the tool again with shorter arguments.', isError: true }
        } else if (call.invalid) {
          res = { content: `Not executed: the arguments were not valid JSON (${call.invalid.reason}). You sent: ${clip(call.invalid.raw, 300)}\nCall the tool again with valid JSON arguments.`, isError: true }
        } else {
          // Names not in the list are still looked up; speaking, handing over jobs, moving the body and recording
          // things aren't run, and the result says so (otherLine)
          res = await runTool(HELPER_TOOLS, ctx, call.name, call.input, { maxResultChars: this.limits().toolResultMaxChars })
        }
        const entry: ActivityInput = { kind: 'tool_result', step: rec.steps, source: 'model', who: call.name, text: firstLine(res.content, 160) }
        if (entry.text !== res.content) entry.detail = res.content
        if (res.isError) entry.isError = true
        const images = res.images ?? []
        if (images.length > 0 && this.deps.pictures) {
          try {
            entry.pictures = images.map((image) => this.deps.pictures!.save(image.data, image.blocks, image.mediaType))
            const scenes = entry.pictures.filter((_, n) => images[n]!.blocks !== undefined)
            if (scenes.length > 0) entry.scenes = scenes
          } catch (e) {
            r.log.add({ kind: 'error', step: rec.steps, text: _('The picture in the tool result could not be saved (the panel cannot show it): {{error}}', { error: errorText(e) }) })
          }
        }
        r.log.add(entry)
        step.calls.push({
          name: call.name,
          input: compactJson(call.invalid ? call.invalid.raw : call.input, INPUT_KEPT),
          result: clip(res.content, RESULT_KEPT),
          ...(res.isError ? { isError: true } : {}),
          ms: Math.round(performance.now() - started),
          ...(entry.pictures ? { pictures: entry.pictures } : {}),
        })
        r.trace.push({ tool: call.name, input: compactJson(call.invalid ? call.invalid.raw : call.input, 400), result: res.content.slice(0, 1500), ...(res.isError ? { isError: true } : {}) })
        if (r.trace.length > TRACE_KEPT) r.trace.shift()
        const part: ToolResultPart = res.isError ? { type: 'tool_result', toolCallId: call.id, content: res.content, isError: true } : { type: 'tool_result', toolCallId: call.id, content: res.content }
        if (res.toolReferences && res.toolReferences.length > 0) part.toolReferences = res.toolReferences
        if (canSee && images.length > 0) part.images = images.map((image) => ({ label: image.label, mediaType: image.mediaType, data: image.data.toString('base64') }))
        results.push(part)
      }
      messages.push({ role: 'user', content: results })
      r.updatedAt = this.now()
      this.persist()
    }
  }

  /**
   * Makes one model call: as for the two lines, it is one model_call entry in the activity log (there when thinking
   * starts, changed in place to the outcome when it returns or fails), with purpose helper.
   * Adds one step to the course.
   */
  private async callModel(r: Running, llm: LlmClient, req: GenerateRequest, n: number, final: boolean): Promise<GenerateResult> {
    const started = performance.now()
    const startedAt = this.now()
    const begun: ActivityModelCall = { state: 'thinking', purpose: 'helper', step: n, startedAt, ...(final ? { final: true as const } : {}) }
    const entry = r.log.add({ kind: 'model_call', step: n, text: modelCallText(begun), call: begun })
    const step: HelperStep = { n, at: startedAt, calls: [], ...(final ? { final: true as const } : {}) }
    r.record.transcript.push(step)
    r.thinkingSince = startedAt
    const settle = (end: Partial<ActivityModelCall>): void => {
      r.thinkingSince = undefined
      const call: ActivityModelCall = { ...begun, ...end, ms: Math.round(performance.now() - started) }
      step.ms = call.ms
      const patch = { text: modelCallText(call), call, ...(call.state === 'failed' ? { isError: true } : {}) }
      if (!r.log.update(entry.id, patch, { persist: true })) r.log.add({ kind: 'model_call', step: n, ...patch })
    }
    try {
      const result = await llm.generate(req)
      const asked = result.message.content.filter((p) => p.type === 'tool_call').length
      if (result.inputTransformations && result.inputTransformations.length > 0) {
        r.log.add({
          kind: 'info',
          step: n,
          text: inputTransformationsText(result.inputTransformations),
          detail: JSON.stringify(result.inputTransformations, null, 2),
        })
      }
      settle({
        state: 'done',
        model: result.model,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        ...(result.usage.cacheReadTokens !== undefined ? { cacheReadTokens: result.usage.cacheReadTokens } : {}),
        ...(result.usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: result.usage.cacheWriteTokens } : {}),
        stop: result.stopReason === 'max_tokens' ? 'truncated' : asked > 0 || result.stopReason === 'tool_use' ? 'tool_calls' : result.stopReason === 'end' ? 'end' : 'other',
        toolCalls: asked,
      })
      step.inputTokens = result.usage.inputTokens
      step.outputTokens = result.usage.outputTokens
      if (result.usage.cacheReadTokens !== undefined) step.cacheReadTokens = result.usage.cacheReadTokens
      r.record.usage.inputTokens += result.usage.inputTokens
      r.record.usage.outputTokens += result.usage.outputTokens
      return result
    } catch (e) {
      const kind = e instanceof LlmError ? e.kind : 'unknown'
      // Being stopped (by the talk line or the owner) is not an error; an abort because the brain is stopping is
      // still recorded as aborted
      if (kind === 'aborted' && r.stopping !== undefined && !r.closing) settle({ state: 'halted', stop: 'halted' })
      else settle({ state: 'failed', stop: 'error', errorKind: kind, error: kind === 'aborted' ? _('The brain is stopping, so this call was aborted') : errorText(e) })
      step.error = kind === 'aborted' ? (r.closing ? _('The brain is stopping, so this call was aborted') : _('Stopped partway through thinking')) : errorText(e)
      throw e
    }
  }

  /** The last text it wrote. */
  private lastText(r: Running): string {
    for (let i = r.record.transcript.length - 1; i >= 0; i--) {
      const text = r.record.transcript[i]!.text
      if (text) return text
    }
    return ''
  }

  /**
   * Finished: record it, save it, hand it back to the talk line. Not handed back when the brain is stopping (after
   * the next start the talk line is told it hadn't finished).
   */
  private finish(r: Running, status: HelperEnd, text: string, note?: string): void {
    const rec = r.record
    const now = this.now()
    r.programRun?.end('stopped', 'the helper ended')
    if (r.closing) {
      rec.status = 'interrupted'
      rec.endedAt = now
      rec.note = _('The brain stopped or restarted before it finished.')
      this.saveRecord(rec)
      r.log.add({ kind: 'turn', text: _('Helper {{id}} did not finish: the brain is stopping ({{calls}}, {{spent}})', { id: rec.id, calls: modelCallsText(rec.steps), spent: spentText(now - rec.startedAt) }) })
      // Stays in running: when close() saves, it is still among those "thinking", and the talk line is told after the
      // next start
      return
    }
    const stoppedNote = (): string =>
      sentences(_('{{why}} (at step {{step}}).', { why: r.stopping ?? _('Stopped'), step: rec.steps }), text ? _('Below is the last thing it wrote before it was stopped; it is not necessarily a conclusion.') : '')
    const why = note ?? (status === 'stopped' ? stoppedNote() : undefined)
    rec.status = status
    rec.endedAt = now
    if (text.length > 0) rec.final = text
    if (why !== undefined) rec.note = why
    this.running.delete(rec.id)
    this.persist()
    this.saveRecord(rec)
    const ms = now - rec.startedAt
    const ending = t(HELPER_END_WORD[status])
    const to = sender(rec)
    r.log.add({ kind: 'turn', text: _('Helper {{id}} ended ({{calls}}, {{spent}}): {{ending}}', { id: rec.id, calls: modelCallsText(rec.steps), spent: spentText(ms), ending }), ...(why !== undefined ? { detail: why } : {}) })
    r.log.add({
      kind: 'relay',
      text:
        to === 'work'
          ? _('Helper {{id}} → work line ({{ending}}): {{text}}', { id: rec.id, ending, text: firstLine(text.length > 0 ? text : _('(left nothing written)'), 120) })
          : _('Helper {{id}} → talk line ({{ending}}): {{text}}', { id: rec.id, ending, text: firstLine(text.length > 0 ? text : _('(left nothing written)'), 120) }),
      detail: [why, text].filter((x): x is string => x !== undefined && x.length > 0).join('\n\n'),
      relay: { type: 'helper', from: 'helper', to },
      ...(status === 'failed' || status === 'context' || status === 'budget' ? { isError: true } : {}),
    })
    const ev: HelperEvent = { type: 'helper', time: now, id: rec.id, task: rec.task, status, steps: rec.steps, ms, text, ...(why !== undefined ? { note: why } : {}), ...(to === 'work' ? { line: 'work' as const } : {}) }
    // An ask is still waiting for it: what it hands back is that tool's result, and no event follows
    if (r.waited) r.waited.ended = ev
    else this.deps.deliver(ev)
  }

  private saveRecord(rec: HelperRecord): void {
    try {
      if (this.deps.store) this.deps.store.saveRecord(rec)
      else this.recent = [structuredClone(rec), ...this.recent.filter((x) => x.id !== rec.id)].slice(0, RECENT_IN_MEMORY)
    } catch (e) {
      console.error('[helpers] could not save the helper record:', errorText(e))
    }
  }

  private persist(): void {
    try {
      this.deps.store?.saveState({
        nextId: this.nextId,
        running: [...this.running.values()].map((r) => ({ id: r.record.id, task: r.record.task, startedAt: r.record.startedAt, steps: r.record.steps, updatedAt: r.updatedAt, ...(r.record.from ? { from: r.record.from } : {}) })),
      })
    } catch (e) {
      console.error('[helpers] could not save the helper state:', errorText(e))
    }
  }

  // ── The context for its tool calls ──

  private toolContext(r: Running, botName: string, canSee: boolean): ToolContext {
    const deps = this.deps
    const id = r.record.id
    const notYours = 'There is no such thing for a helper.'
    const feedback = deps.feedback
    return {
      botName,
      helper: id,
      signal: r.abort.signal,
      ...(deps.workerStatus ? { worker: { tell: () => notYours, status: (detail: boolean) => deps.workerStatus!(detail), stop: async () => notYours } } : {}),
      ...(deps.chatLog ? { chatLog: deps.chatLog } : {}),
      activityLog: deps.log,
      // Each helper's program has its own slot: it neither blocks nor is blocked by the two lines or other helpers
      programSlot: `helper:${id}`,
      canSeeImages: () => canSee,
      maxResultChars: () => this.limits().toolResultMaxChars,
      bridge: deps.bridge,
      memory: deps.memory,
      reminders: deps.reminders,
      manuals: deps.manuals,
      ...(deps.packdata ? { packdata: deps.packdata } : {}),
      ...(deps.design ? { design: deps.design } : {}),
      ...(deps.planner ? { planner: deps.planner } : {}),
      ...(deps.firstPerson ? { firstPerson: deps.firstPerson } : {}),
      ...(deps.methods ? { methods: deps.methods } : {}),
      ...(feedback
        ? {
            feedback: {
              submit: (input) => {
                const versions = deps.versions?.() ?? { brain: 'unknown' }
                const res = feedback.submit(input, {
                  bot: botName,
                  brainVersion: versions.brain,
                  ...(versions.mod !== undefined ? { modVersion: versions.mod } : {}),
                  instruction:
                    sender(r.record) === 'work'
                      ? _("Helper {{id}}'s task (written by the work line): {{task}}", { id, task: r.record.task })
                      : _("Helper {{id}}'s task (written by the talk line): {{task}}", { id, task: r.record.task }),
                  recentTools: [...r.trace],
                  tasks: [],
                })
                if ('full' in res) return res
                if (!res.merged) r.log.add({ kind: 'info', text: _('Helper {{id}} added an entry to the feedback book ({{report}}): {{title}}', { id, report: res.report.id, title: res.report.title }) })
                return { id: res.report.id, merged: res.merged, count: res.report.count }
              },
            },
          }
        : {}),
      questProgress: deps.caches.questProgress,
      surroundings: deps.caches.surroundings,
      ...(deps.design ? { queryFromProgram: (name: string, input: unknown) => this.query(r, name, input) } : {}),
      now: () => this.now(),
      ...(deps.defaultPlayer ? { defaultPlayer: deps.defaultPlayer } : {}),
      hooks: {
        programStarted: (code) => {
          r.programCalls = 0
          r.programRun = new RunRecorder({ log: r.log, now: () => this.now(), ...(deps.runLogs ? { store: deps.runLogs } : {}) }, { id: deps.nextProgramId(), kind: 'program', name: '', code })
        },
        programEnded: (how) => {
          r.programRun?.end(how.ok ? 'done' : 'failed', how.note)
          r.programRun = undefined
        },
      },
    }
  }

  /**
   * A tool called inside a run_program program: only lookup tools, by the same path as when it calls one directly;
   * each call goes into that program's run record.
   */
  private async query(r: Running, name: string, input: unknown): Promise<ProgramToolResult> {
    const record = r.programRun
    const n = ++r.programCalls
    const since = this.now()
    record?.waiting(name, input)
    let out: ProgramToolResult
    if (!QUERY_TOOLS.includes(name) || !r.ctx) {
      const lookups = QUERY_TOOLS.filter((q) => !LEGACY_TOOLS.some((old) => old.name === q))
      out = { ok: false, text: noSuchToolInProgram(name) ?? `${name} cannot be called from run_program: a program there can only look things up (${lookups.join(', ')}). Acting is the worker line's; say in what you hand back what should be done.` }
    } else {
      const res = await runTool(HELPER_TOOLS, r.ctx, name, input, { maxResultChars: this.limits().toolResultMaxChars })
      out = { ok: res.isError !== true, text: res.content, ...(res.data !== undefined ? { data: res.data } : {}) }
    }
    record?.call({ n, tool: name, input, ok: out.ok, text: out.text, ms: this.now() - since })
    return out
  }

  // ── For the talk line (helper_status) and the panel ──

  private nowView(r: Running): HelperNow {
    const { transcript, ...rest } = r.record
    const lastTool = [...transcript].reverse().find((s) => s.calls.length > 0)?.calls.at(-1)?.name
    return { ...structuredClone(rest), ...(r.thinkingSince !== undefined ? { thinkingSince: r.thinkingSince } : {}), ...(lastTool !== undefined ? { lastTool } : {}) }
  }

  /** Finished ones (without the course), newest first. */
  private ended(limit: number): HelperSummary[] {
    if (this.deps.store) return this.deps.store.list(limit)
    return this.recent.slice(0, limit).map(({ transcript: _t, ...rest }) => rest)
  }

  private briefEn(r: Running, now: number): string {
    const rec = r.record
    return `${rec.id}: "${firstLine(rec.task, 80)}" (thinking for ${Math.max(0, Math.round((now - rec.startedAt) / 1000))} s, ${rec.steps} of at most ${rec.maxSteps} steps)`
  }

  private statusText(id: string | undefined, stop: boolean, line: LineName): string {
    const now = this.now()
    if (id === undefined) {
      const running = [...this.running.values()].filter((x) => !x.waited)
      const ended = this.ended(RECENT_LISTED)
      const lines = [running.length === 0 ? `No helper is thinking now (at most ${HELPERS_MAX} at once).` : `Thinking now (${running.length} of at most ${HELPERS_MAX}):`]
      for (const r of running) lines.push(`- ${this.briefEn(r, now)}`)
      if (ended.length > 0) {
        lines.push('Ended most recently:')
        for (const s of ended) lines.push(`- ${s.id} ${endWord(s.status)} after ${s.steps} step(s): "${firstLine(s.task, 60)}"${s.final ? ` → ${firstLine(s.final, 100)}` : ''}`)
      }
      if (running.length + ended.length > 0) lines.push('With id: one of them in full.')
      return lines.join('\n')
    }
    const r = this.running.get(id)
    if (stop) {
      if (r && this.stop(id, line === 'work' ? _('Stopped by the work line with helper_status') : _('Stopped by the talk line with helper_status'))) return `Stopping ${id}. What it has so far comes to the line that sent it as an event once it has stopped.`
      if (r) return `${id} is already stopping; what it has so far comes to the line that sent it as an event.`
      const rec = this.view(id)
      return rec ? `${id} is not thinking any more: it ${endWord(rec.status)}.` : `There is no helper ${id}.`
    }
    if (r) {
      const rec = r.record
      const lines = [
        `${id} is thinking: ${rec.steps} of at most ${rec.maxSteps} steps done, for ${Math.max(0, Math.round((now - rec.startedAt) / 1000))} s${r.thinkingSince !== undefined ? `; now thinking about step ${rec.steps + 1}` : ''}.`,
        `Task: ${rec.task}`,
      ]
      const calls = rec.transcript.flatMap((s) => s.calls.map((c) => ({ n: s.n, c }))).slice(-6)
      if (calls.length > 0) {
        lines.push(`Its last ${calls.length} tool call(s):`)
        for (const { n, c } of calls) lines.push(`- step ${n}: ${c.name} ${clip(c.input, 120)} → ${c.isError ? 'FAILED: ' : ''}${firstLine(c.result ?? '(not back yet)', 160)}`)
      }
      const last = this.lastText(r)
      if (last) lines.push(`The last thing it wrote: ${clip(last, 1500)}`)
      lines.push(`Its whole log: read_log with helper: "${id}".`)
      return lines.join('\n')
    }
    const rec = this.view(id)
    if (!rec) return `There is no helper ${id}.`
    const spent = rec.endedAt !== undefined ? ` in ${Math.max(0, Math.round((rec.endedAt - rec.startedAt) / 1000))} s` : ''
    return [
      `${id} ${endWord(rec.status)} after ${rec.steps} step(s)${spent}.${rec.note ? ` (${rec.note})` : ''}`,
      `Task: ${rec.task}`,
      rec.final ? `What it handed back:\n${rec.final}` : 'It left nothing written.',
      `Its whole log: read_log with helper: "${id}".`,
    ].join('\n')
  }
}

/** The line that sent this helper. */
function sender(rec: Pick<HelperRecord, 'from'>): LineName {
  return rec.from ?? 'talk'
}

/**
 * What ask returns when its helper ended within the wait: how it ended when that wasn't plainly done, then what it
 * wrote, verbatim.
 */
function askedText(ev: HelperEvent): string {
  const how = `Helper ${ev.id} ${endWord(ev.status)} after ${ev.steps} step(s), ${Math.max(0, Math.round(ev.ms / 1000))} s.`
  if (ev.status === 'done') return ev.text.length > 0 ? ev.text : `${how} It left nothing written.`
  return [ev.note ? `${how} ${ev.note}` : how, ev.text.length > 0 ? ev.text : 'It left nothing written.'].join('\n')
}

/** A model API error as one sentence: its kind, the HTTP status and the original words. */
function llmErrorText(e: unknown): string {
  return e instanceof LlmError ? `${e.kind}${e.status !== undefined ? ` (HTTP ${e.status})` : ''}: ${e.message}` : errorText(e)
}

function endWord(status: HelperRecord['status']): string {
  return status === 'running' ? 'is thinking' : END_EN[status]
}
