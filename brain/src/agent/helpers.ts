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
// Calling the model, running tools and logging use the same set as the two lines: runTool, lineToolSpecs,
// RunRecorder, modelCallText and the format of log entries.
// The loop of a turn is its own: the one for the two lines (agent.ts) is entangled with history, compaction, halting,
// the event queue and routines, none of which a helper needs.

import { keepLatestImages, LlmError, textOf } from '../llm/index.ts'
import type { GenerateRequest, GenerateResult, LlmClient, Message, UserPart } from '../llm/index.ts'
import type { FeedbackToolCall } from '../store/feedback.ts'
import type { HelperRecord, HelperState, HelperStep, HelperStore, HelperSummary } from '../store/helpers.ts'
import { _, t } from '../i18n/agent.ts'
import { clip } from '../tools/format.ts'
import { manualText } from '../store/manuals.ts'
import { HELPERS_MAX, HELPER_TOOLS, lineToolSpecs } from '../tools/index.ts'
import type { HelperAccess, LineName, ToolContext } from '../tools/index.ts'
import { whenAborted } from './agent.ts'
import type { AgentSettings } from './agent.ts'
import { buildSnapshot } from './context.ts'
import { HELPER_END_WORD, modelCallsText, sentences, spentText } from './events.ts'
import type { AgentEvent, HelperEnd } from './events.ts'
import { toolParts } from './parts.ts'
import type { BrainParts, Caches } from './parts.ts'
import { buildHelperPrompt } from './prompt.ts'
import { LIVE_IMAGES_MAX, ProgramRuns, TRACE_CALLS_KEPT, appendToStepMessages, argumentsText, callBrief, callMeant, callModel, llmErrorText, runToolCall } from './steps.ts'
import type { ActiveStepLog, OwnLog } from './steps.ts'
import { requestTokens, windowLimits } from './window.ts'
import type { ModelWindow, WindowLimits } from './window.ts'
import { atMost, defined, errorText, firstLine, keepLast } from '../util.ts'

export { HELPERS_MAX }

/** The event for a finished helper (the one handed to the talk line). */
export type HelperEvent = Extract<AgentEvent, { type: 'helper' }>

export interface HelpersDeps extends BrainParts {
  /**
   * The talk line's settings: the name, this server, the daily token limit and the size limit for a single tool
   * result all follow it.
   */
  settings(): AgentSettings
  /** How many steps each helper may take at most (helperMaxSteps in the settings). */
  maxSteps(): number
  /** The model helpers use. When the owner hasn't chosen one for them, the layer above provides the talk line's. */
  model: { llm(): LlmClient | undefined; name(): string | undefined; canSee(): boolean; window(): ModelWindow }
  caches: Caches
  /** The text work_line_status gives (agent/lines.ts). */
  workerStatus(detail: boolean): Promise<string>
  /** Number for a run_program program (p12): counted on together with the two lines, so none repeats. */
  nextProgramId(): string
  /** A helper has finished: hand it to the line that sent it (waking it). */
  deliver(ev: HelperEvent): void
  /** How long the talk line's ask waits for what a helper hands back before leaving it to think on. */
  askWaitMs?(): number
  /** Storage on disk; without it everything stays in memory (tests, or no data directory). */
  store?: HelperStore | undefined
  /** Whose quest book progress is looked up by default. */
  defaultPlayer(): string | undefined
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
  log: OwnLog
  programs: ProgramRuns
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
  _('[System] Your context is nearly full. Tools cannot be called in this step. What you write next is handed back as is: what you have found and thought so far, and what you have not finished looking into.')

const FINAL_NOTE = (steps: number): string =>
  _('[System] You have reached the {{steps}}-step limit. Tools cannot be called in this step. What you write next is handed back as is: what you have found and thought so far, and what you have not finished looking into.', { steps })

export class Helpers {
  /** The limits helpers run with: the configured ones, held to what their model's context window allows. */
  private limits(): WindowLimits {
    const { contextWindow, maxOutputTokens } = this.deps.model.window()
    return windowLimits(contextWindow, this.deps.settings(), maxOutputTokens)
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
    return this.deps.now?.() ?? Date.now()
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
    await atMost(CLOSE_WAIT_MS, Promise.all(all.map((r) => r.done)))
    this.persist()
  }

  /** Whether any is thinking (automatic logout looks at this: it stays online if so). */
  busy(): boolean {
    return this.running.size > 0
  }

  /** The interface the talk line's tools need. */
  access(line: LineName): HelperAccess {
    return { start: (task, manuals) => this.dispatch(task, line, false, manuals).text, ask: (question, signal, manuals, arrival) => this.ask(question, signal, manuals, arrival), status: (id, stop) => this.statusText(id, stop, line) }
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
    if (r) return { ...structuredClone(r.record), ...defined({ thinkingSince: r.thinkingSince }) }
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
    const lines = [_('Helpers thinking (at most {{max}} at once; what each hands back wakes you):', { max: HELPERS_MAX })]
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
  private dispatch(task: string, line: LineName, asked = false, manuals: readonly string[] = []): { text: string; running?: Running } {
    if (this.closed) return { text: 'Not started: the brain is shutting down.' }
    const now = this.now()
    const background = [...this.running.values()].filter((r) => !r.waited)
    if (!asked && background.length >= HELPERS_MAX) {
      const list = background.map((r) => `- ${this.briefEn(r, now)}`)
      return { text: `Not started: ${HELPERS_MAX} helpers are already thinking, the most there can be at once:\n${list.join('\n')}\nhelper_status with an id and stop: true stops one.` }
    }
    const llm = this.deps.model.llm()
    if (!llm) return { text: 'Not started: there is no model for helpers to think with.' }
    const id = `h${this.nextId++}`
    const model = this.deps.model.name()
    const record: HelperRecord = { id, task, ...(line === 'work' ? { from: 'work' as const } : {}), ...(asked ? { asked: true as const } : {}), ...(manuals.length > 0 ? { manuals: [...manuals] } : {}), status: 'running', startedAt: now, steps: 0, maxSteps: this.deps.maxSteps(), ...(model ? { model } : {}), usage: { inputTokens: 0, outputTokens: 0 }, transcript: [] }
    const log: OwnLog = {
      add: (entry, opts) => this.deps.log.add({ ...entry, agent: 'helper', helper: id }, opts),
      update: (entryId, patch, opts) => this.deps.log.update(entryId, patch, opts),
      remove: (entryId) => this.deps.log.remove(entryId),
    }
    const r: Running = {
      record,
      abort: new AbortController(),
      closing: false,
      updatedAt: now,
      log,
      programs: new ProgramRuns({
        log,
        runLogs: this.deps.runLogs,
        now: () => this.now(),
        nextId: this.deps.nextProgramId,
        tools: HELPER_TOOLS,
        toAct: "Acting is the work line's; say in what you hand back what should be done.",
      }),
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
    return { running: r, text: `Helper ${id} is thinking about it now (at most ${record.maxSteps} steps). What it finds comes to you as an event. ${count} of ${HELPERS_MAX} helpers are thinking now.` }
  }

  /**
   * The talk line's ask: sends a helper off with the question and waits for what it hands back, which becomes the
   * tool result. When the wait runs out, the turn is interrupted or something arrives for the line, the helper thinks on
   * and hands back with an event like any other.
   */
  private async ask(question: string, signal?: AbortSignal, manuals?: readonly string[], arrival?: AbortSignal): Promise<string> {
    const sent = this.dispatch(question, 'talk', true, manuals)
    const r = sent.running
    if (!r) return sent.text
    const waited = r.waited!
    const id = r.record.id
    const waitMs = this.deps.askWaitMs?.() ?? ASK_WAIT_MS
    const over = new AbortController()
    const interrupted = signal ? [whenAborted(AbortSignal.any([signal, over.signal])).then(() => 'your turn was interrupted')] : []
    const arrived = arrival ? [whenAborted(AbortSignal.any([arrival, over.signal])).then(() => 'something arrived for you meanwhile')] : []
    const why = await atMost(waitMs, Promise.race([r.done.then(() => 'it is still thinking'), ...interrupted, ...arrived]))
    over.abort()
    const ended = waited.ended
    if (ended) return askedText(ended)
    // Still thinking (or the brain is stopping): from here on it is one of those thinking in the background
    delete r.waited
    if (this.closed) return `Helper ${id} was looking into it when the brain began shutting down; it did not finish.`
    return `No answer yet: ${why ?? `unfinished after ${Math.round(waitMs / 1000)} s`}. Helper ${id} continues (${r.record.steps} of at most ${r.record.maxSteps} steps so far), and what it finds comes to you as an event. helper_status with id "${id}" shows how far it is.`
  }

  // ── One helper, from start to finish ──

  private async run(r: Running, llm: LlmClient): Promise<void> {
    const settings = this.deps.settings()
    const rec = r.record
    const canSee = this.deps.model.canSee()
    const system = buildHelperPrompt({
      botName: settings.botName,
      steps: rec.maxSteps,
      memory: this.deps.memory.lines(),
      manuals: this.deps.manuals.list(),
      ...defined({
        guide: this.deps.packdata?.guide && { pages: this.deps.packdata.guide.size },
        environment: settings.environment,
        methods: this.deps.methods?.list(),
      }),
    })
    const lineSpecs = lineToolSpecs(HELPER_TOOLS, { canSee, line: 'helper', foundBy: llm.loadsFoundTools ? 'reference' : 'call' })
    const tools = lineSpecs.tools
    const deferredTools = llm.loadsFoundTools ? lineSpecs.deferred : []
    const ctx = this.toolContext(r, settings.botName, canSee)
    // Where the body is, who is online and what time it is at the moment of sending: useful for designing and for
    // finding things (what couldn't be obtained is stated in it)
    const snapshot = await buildSnapshot(this.deps.bridge, settings.botName, [], this.now()).then(
      (s) => s.text,
      (e: unknown) => _('Could not get it: {{error}}', { error: errorText(e) }),
    )
    // The manuals its sender named come with the task, so its first step can already act on them; one deleted since
    // is left out
    const given = (rec.manuals ?? []).flatMap((name) => {
      const manual = this.deps.manuals.get(name)
      return manual ? [_('[Manual "{{name}}"]\n{{text}}', { name: manual.name, text: manualText(manual) })] : []
    })
    const opening = [_('[Your task]\n{{task}}\n\n[Current state] (when you were sent out)\n{{state}}', { task: rec.task, state: snapshot }), ...given].join('\n\n')
    const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: opening }] }]
    const signal = r.abort.signal
    let lastText = ''
    let activeStep: ActiveStepLog | undefined
    let finalNoted = false

    for (;;) {
      if (signal.aborted) return this.finish(r, 'stopped', lastText)
      const limit = this.deps.settings().dailyTokenLimit
      if (limit > 0 && this.deps.todayTokens() >= limit) {
        return this.finish(r, 'budget', lastText, sentences(_("Today's model usage reached its limit ({{limit}} tokens); it stopped at step {{step}}.", { limit, step: rec.steps }), lastText ? _('Below is the last thing it wrote before that.') : ''))
      }
      // The limit is reached: one more chance, without tools, to write up what it has so far as its reply
      // A helper's history is not compacted: when the next request would no longer fit its model's context window, it
      // writes up what it has, as at the step limit
      const requestMax = this.limits().requestMax
      const full = rec.steps > 0 && requestMax !== undefined && requestTokens({ system, tools, messages }) > requestMax
      const final = rec.steps >= rec.maxSteps || full
      if (final && !finalNoted) {
        const last = messages[messages.length - 1]
        if (last && last.role === 'user') {
          last.content.push({ type: 'text', text: full ? FULL_NOTE() : FINAL_NOTE(rec.maxSteps) })
          finalNoted = true
        }
      }
      let result: GenerateResult
      try {
        result = await this.callModel(
          r,
          llm,
          { system, messages: keepLatestImages(messages, LIVE_IMAGES_MAX), tools, ...(deferredTools.length > 0 ? { deferredTools } : {}), signal },
          rec.steps + 1,
          final,
          activeStep,
          (next) => {
            activeStep = next
          },
        )
      } catch (e) {
        if (signal.aborted) return this.finish(r, 'stopped', lastText)
        const before = lastText ? _('Below is the last thing it wrote before that.') : ''
        if (final) return this.finish(r, 'limit', lastText, sentences(_('It reached the {{max}}-step limit for each helper, and the model call meant to have it write what it hands back failed ({{error}}).', { max: rec.maxSteps, error: llmErrorText(e) }), before))
        if (e instanceof LlmError && e.kind === 'context_length') {
          return this.finish(r, 'context', lastText, sentences(_('The model interface said the context was too long (at step {{step}}); helpers do not compact their history, so it stopped here.', { step: rec.steps + 1 }), before))
        }
        return this.finish(r, 'failed', lastText, sentences(_('The model interface failed ({{error}}); it stopped at step {{step}}.', { error: llmErrorText(e), step: rec.steps + 1 }), lastText ? _('Below is the last thing it wrote before the error.') : ''))
      }
      const continuing = result.sameStep === true && rec.transcript.length > 0
      if (continuing) {
        rec.usage.inputTokens += result.usage.inputTokens
        rec.usage.outputTokens += result.usage.outputTokens
      } else {
        rec.steps++
      }
      r.updatedAt = this.now()
      const step = rec.transcript[rec.transcript.length - 1]!
      if (!continuing) messages.push(result.message)
      const text = textOf(result.message.content).trim()
      if (text.length > 0) {
        step.text = step.text ? `${step.text}\n${text}` : text
        lastText = text
        r.log.add({ kind: 'model_text', step: rec.steps, text })
      }
      const calls = result.message.content.filter((p) => p.type === 'tool_call')
      if (final && !continuing) {
        const ignored = calls.length === 0 ? '' : calls.length === 1 ? _('It also wanted to call 1 tool in this step; that call was not run.') : _('It also wanted to call {{count}} tools in this step; they were not run.', { count: calls.length })
        const limitNote = full
          ? _("Its context was nearly full ({{steps}} steps in), so it wrote this without calling more tools.", { steps: rec.steps })
          : text.length > 0
            ? _('It reached the {{max}}-step limit for each helper; this is what it wrote in its most recent step.', { max: rec.maxSteps })
            : _('It reached the {{max}}-step limit for each helper; it wrote nothing in the last step, so below is what it wrote most recently.', { max: rec.maxSteps })
        return this.finish(r, full ? 'context' : 'limit', text.length > 0 ? text : lastText, sentences(limitNote, ignored))
      }
      if (calls.length === 0) return this.finish(r, 'done', text)

      const results: UserPart[] = []
      for (const made of calls) {
        const call = callMeant(HELPER_TOOLS, made)
        const started = performance.now()
        const refused = signal.aborted ? 'Not executed: you were stopped before this call ran.' : undefined
        const { res, part, pictures } = await runToolCall(call, { log: r.log, where: { step: rec.steps }, tools: HELPER_TOOLS, ctx, cutOff: result.stopReason === 'max_tokens', pictures: this.deps.pictures }, refused)
        step.calls.push({
          name: call.name,
          input: argumentsText(call, INPUT_KEPT),
          result: clip(res.content, RESULT_KEPT),
          ...(res.isError ? { isError: true } : {}),
          ms: Math.round(performance.now() - started),
          ...defined({ pictures }),
        })
        keepLast(r.trace, TRACE_CALLS_KEPT, callBrief(call, res))
        results.push(part)
      }
      if (continuing) appendToStepMessages(messages, result.message.content, results)
      else messages.push({ role: 'user', content: results })
      r.updatedAt = this.now()
      this.persist()
    }
  }

  /** Makes one model call, as the two lines do, and adds one step to the course when a new step settles. */
  private async callModel(
    r: Running,
    llm: LlmClient,
    req: GenerateRequest,
    n: number,
    closing: boolean,
    continuing?: ActiveStepLog,
    onActiveStep?: (step: ActiveStepLog | undefined) => void,
  ): Promise<GenerateResult> {
    const startedAt = this.now()
    const final = closing ? { final: true as const } : {}
    let recordedStep: HelperStep | undefined
    const ensureStep = (): HelperStep => {
      if (!recordedStep) {
        recordedStep = { n, at: startedAt, calls: [], ...final }
        r.record.transcript.push(recordedStep)
      }
      return recordedStep
    }
    r.thinkingSince = startedAt
    try {
      return await callModel(llm, req, { state: 'thinking', purpose: 'helper', step: n, startedAt, ...final }, {
        log: r.log,
        continuing,
        onActiveStep,
        settled: ({ state, ms, inputTokens, outputTokens, cacheReadTokens, error }) => {
          r.thinkingSince = undefined
          const step = ensureStep()
          Object.assign(step, defined({ ms, inputTokens, outputTokens, cacheReadTokens, error: state === 'halted' ? _('Stopped partway through thinking') : error }))
          r.record.usage.inputTokens += inputTokens ?? 0
          r.record.usage.outputTokens += outputTokens ?? 0
        },
        // Being stopped (by the talk line or the owner) is not an error; an abort because the brain is stopping is
        // still recorded as aborted
        aborted: () => (r.stopping !== undefined && !r.closing ? undefined : _('The brain is stopping, so this call was aborted')),
      })
    } finally {
      r.thinkingSince = undefined
    }
  }

  /** The last text it wrote. */
  private lastText(r: Running): string {
    return r.record.transcript.findLast((step) => step.text)?.text ?? ''
  }

  /**
   * Finished: record it, save it, hand it back to the talk line. Not handed back when the brain is stopping (after
   * the next start the talk line is told it hadn't finished).
   */
  private finish(r: Running, status: HelperEnd, text: string, note?: string): void {
    const rec = r.record
    const now = this.now()
    r.programs.stop('the helper ended')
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
    r.log.add({ kind: 'turn', text: _('Helper {{id}} ended ({{calls}}, {{spent}}): {{ending}}', { id: rec.id, calls: modelCallsText(rec.steps), spent: spentText(ms), ending }), ...defined({ detail: why }) })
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
    const ev: HelperEvent = { type: 'helper', time: now, id: rec.id, task: rec.task, status, steps: rec.steps, ms, text, ...defined({ note: why }), ...(to === 'work' ? { line: 'work' as const } : {}) }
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
        running: [...this.running.values()].map(({ record: { id, task, startedAt, steps, from }, updatedAt }) => ({ id, task, startedAt, steps, updatedAt, ...defined({ from }) })),
      })
    } catch (e) {
      console.error('[helpers] could not save the helper state:', errorText(e))
    }
  }

  // ── The context for its tool calls ──

  private toolContext(r: Running, botName: string, canSee: boolean): ToolContext {
    const { id, task } = r.record
    const notYours = 'There is no such thing for a helper.'
    const ctx: ToolContext = {
      ...toolParts(this.deps, {
        botName,
        canSee,
        maxResultChars: () => this.limits().toolResultMaxChars,
        trace: () => ({
          instruction:
            sender(r.record) === 'work'
              ? _("Helper {{id}}'s task (written by the work line): {{task}}", { id, task })
              : _("Helper {{id}}'s task (written by the talk line): {{task}}", { id, task }),
          recentTools: [...r.trace],
          tasks: [],
        }),
        reported: (report) => r.log.add({ kind: 'info', text: _('Helper {{id}} added an entry to the feedback book ({{report}}): {{title}}', { id, report: report.id, title: report.title }) }),
      }),
      helper: id,
      signal: r.abort.signal,
      worker: { tell: () => notYours, status: this.deps.workerStatus, stop: async () => notYours },
      // Each helper's program has its own slot: it neither blocks nor is blocked by the two lines or other helpers
      programSlot: `helper:${id}`,
      ...(this.deps.design ? { queryFromProgram: (name: string, input: unknown) => r.programs.query(name, input, ctx) } : {}),
      defaultPlayer: this.deps.defaultPlayer,
      hooks: r.programs.hooks,
    }
    return ctx
  }

  // ── For the talk line (helper_status) and the panel ──

  private nowView(r: Running): HelperNow {
    const { transcript, ...rest } = r.record
    const lastTool = transcript.findLast((s) => s.calls.length > 0)?.calls.at(-1)?.name
    return { ...structuredClone(rest), ...defined({ thinkingSince: r.thinkingSince, lastTool }) }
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
      if (r && this.stop(id, line === 'work' ? _('Stopped by the work line with helper_status') : _('Stopped by the talk line with helper_status'))) return `Stopping ${id}. What it has so far comes to the line that sent it as an event.`
      if (r) return `${id} is already stopping.`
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

function endWord(status: HelperRecord['status']): string {
  return status === 'running' ? 'is thinking' : END_EN[status]
}
