// Routines: a program the model wrote runs in the background and can call tools one after another (lookups return
// their result directly; calls that start a task wait for the task to finish before going on).
// Once the model has started one, its turn can end; when the routine finishes, fails, is stopped or hits a limit, the
// model is woken with its log.
//
// Every tool called in a routine takes the same path as when the model calls it itself (runTool), with the same
// validation. Each step goes into the run's own record (run-log.ts); the panel's conversation log has one summary
// that keeps updating, plus the steps that failed.
// The program itself runs in the sandbox as always (script/sandbox.ts), without access to files or the network;
// calling tools is the only extra opening it has.
// What keeps it in check: total duration (the owner sets the default and the maximum on the panel), consecutive
// failures, the program's own computing time, and tool calls per second (above that it waits automatically, without
// an error); it can be stopped at any time. There is no limit on how many tools it calls or tasks it starts: a job
// that hauls over ten thousand items in one go should get to finish in one go. Only one runs at a time.

import type { BridgeApi } from '../bridge/api.ts'
import { BridgeError } from '../bridge/protocol.ts'
import type { TaskInfo } from '../bridge/protocol.ts'
import type { DesignWorkspace, ProgramRun } from '../design/index.ts'
import { _ } from '../i18n/agent.ts'
import type { ProgramCall, ProgramCallResult } from '../script/sandbox.ts'
import type { ActivityLog } from '../store/activity-log.ts'
import { clip, compactJson, dataForPrograms, formatTask, taskFiltersWritten } from '../tools/format.ts'
import type { ActivityRun } from '../store/activity-log.ts'
import { RunRecorder } from './run-log.ts'
import type { RunLogStore } from './run-log.ts'
import { DEFAULT_RESULT_MAX_CHARS, runTool } from '../tools/index.ts'
import { unawaitedNote } from '../tools/programs.ts'
import type { Tool, ToolContext, ToolResult } from '../tools/index.ts'
import { clockTime, spentText } from './events.ts'
import { errorText, keepLast } from '../util.ts'

export interface RoutineLimits {
  /** The longest it may take from start to finish when no duration is given (waiting for tasks included). */
  wallMs: number
  /** The longest duration it gets when it asks for one itself. */
  maxWallMs: number
  /** Stop after this many failures in a row. */
  failuresInARow: number
  /** How long the program itself may compute (waiting for tool results not included). */
  computeMs: number
  /**
   * Maximum tool calls per second: above that it waits a moment before the call, which isn't an error. Keeps an
   * endless loop from overwhelming the game server.
   */
  callsPerSecond: number
}

/**
 * The two durations are used when nobody has configured them; normally the owner sets them in the panel's settings
 * (the agent asks each time a routine starts).
 */
export const DEFAULT_ROUTINE_LIMITS: RoutineLimits = { wallMs: 120 * 60_000, maxWallMs: 12 * 60 * 60_000, failuresInARow: 3, computeMs: 20_000, callsPerSecond: 20 }
/** Tools that can't be called in a routine: it can't run programs or start routines itself. */
export const ROUTINE_BLOCKED_TOOLS: readonly string[] = ['run_program', 'start_routine', 'stop_routine', 'routine_status']
const CALLS_KEPT = 12
const LOGS_KEPT = 40
const LOG_LINE_CHARS = 300
/**
 * While waiting for a task to end, ask for its state this often: the end event may have been lost (disconnect and
 * reconnect).
 */
const TASK_POLL_MS = 5000

export type RoutineStatus = 'running' | 'done' | 'failed' | 'stopped' | 'limit'

export interface RoutineCall {
  n: number
  tool: string
  /** The arguments, shortened. */
  input: string
  ok: boolean
  /** The first line of the result, shortened. */
  result: string
  ms: number
  taskId?: string
}

/** A task started or ended (those two kinds among the agent's events). */
export interface RoutineTaskEvent {
  type: 'task_started' | 'task_ended'
  time: number
  task: TaskInfo
}

/**
 * What a routine looks like now (or at its end): used for routine_status, the panel, and the message that wakes the
 * model.
 */
export interface RoutineView {
  id: string
  name: string
  status: RoutineStatus
  startedAt: number
  endedAt?: number
  /** How many tool calls it made, and how many of them started a task. */
  calls: number
  actions: number
  /**
   * How many times the program waited by itself (wait, setTimeout) and for how long in total (ms). Absent when it
   * never waited.
   */
  waits?: { count: number; ms: number }
  /** The step it is waiting on. */
  current?: { tool: string; input: string; since: number; taskId?: string }
  /** The most recent calls. */
  recent: RoutineCall[]
  /** The most recent lines the program logged. */
  logs: string[]
  /** How many earlier log lines weren't kept (only the last LOGS_KEPT lines are). */
  logsDropped?: number
  /**
   * The program's log is full (it keeps only this many characters in total): nothing logged after that was kept, so
   * the lines above aren't the latest. The number is that limit.
   */
  logFull?: number
  /**
   * How many entries weren't kept (or only their beginning was) after the log was full; known only when the routine
   * ends.
   */
  logLost?: number
  /** Why it ended (English, for the model). */
  ending?: string
  /** Why it ended (in the owner's language: for the activity log and the panel). */
  endingText?: string
  /** The value the program returned (only the beginning when too long, see valueLength). */
  value?: string
  /** How long the returned value originally was; present only when it is longer than value (it was cut). */
  valueLength?: number
  /** Blueprint drafts it saved. */
  drafts?: string[]
  /** How many tool calls had no result yet when the program ran to its end (it didn't await them). */
  unawaited?: number
  /** The first few of them: the tool's name and its input, shortened. */
  unawaitedCalls?: string[]
  /** How long this run may take at most (ms). */
  limitMs?: number
  /**
   * A structured snapshot of this run (for the panel): how many calls, how many tasks started, how many errors, and
   * which file has the full record.
   */
  run?: ActivityRun
}

export interface RoutineDeps {
  design: DesignWorkspace
  bridge: BridgeApi
  botName(): string
  tools: readonly Tool[]
  /**
   * The context for tool calls: the same one used when the model calls tools, except that a started task is also
   * reported here.
   */
  context(onTaskStarted: (task: TaskInfo) => void): ToolContext
  log: Pick<ActivityLog, 'add' | 'update'>
  now(): number
  /** The number of the first routine started here (r<number>); 1 when left out. */
  firstNumber?: number
  /** The routine ended. */
  ended(view: RoutineView): void
  /**
   * Cancels the task it is doing when the routine is stopped (through the agent, so that this cancel doesn't wake the
   * model again).
   */
  cancelTask(id: string): Promise<void>
  /** Returns a held task event to the agent's event entry point (by then it is clear who started the task). */
  redeliver(ev: RoutineTaskEvent): void
  /**
   * The limits. A function is asked each time a routine starts (when the owner changes the duration on the panel, the
   * next routine follows the new one).
   */
  limits?: Partial<RoutineLimits> | (() => Partial<RoutineLimits>)
  /** Where the full record of each run is written; nothing is written to disk when absent. */
  runs?: RunLogStore
  /**
   * The current "size limit for a single tool result": the program gets at most this many characters of text from a
   * tool result (data isn't limited), and the program's return value is cut to it too.
   */
  maxResultChars?(): number
}

interface Running {
  view: RoutineView
  abort: AbortController
  limits: RoutineLimits
  failures: number
  timer: NodeJS.Timeout
  /** Tasks the routine started that haven't ended: task id → the resolve of the promise waiting for it. */
  waiters: Map<string, (task: TaskInfo) => void>
  owned: Set<string>
  /** Task ends that arrived before the waiting began. */
  finished: Map<string, TaskInfo>
  /** How many tool calls are being executed (not returned yet). */
  calling: number
  /** Events for tasks of unknown origin that arrived before a tool call returned; see hold. */
  held: RoutineTaskEvent[]
  ended: boolean
  /** The recorder of this run: everything goes to the file, the conversation log gets one summary. */
  record: RunRecorder
  /** When the most recent calls started (ms, monotonic clock): used for the rate limit. */
  stamps: number[]
  /**
   * When it started (monotonic clock): the same clock as the total-duration timer, for working out how much time is
   * left.
   */
  startedMono: number
}

export class RoutineRunner {
  private readonly deps: RoutineDeps
  private running: Running | undefined
  private last: RoutineView | undefined
  private seq: number
  /** The "cancel task" sent when it stopped (counts as done whether or not it succeeded). */
  private canceling: Promise<void> = Promise.resolve()

  constructor(deps: RoutineDeps) {
    this.deps = deps
    this.seq = deps.firstNumber ?? 1
  }

  /** The running routine; without one, the last that finished (undefined if none ever ran). */
  view(): RoutineView | undefined {
    const view = this.running?.view ?? this.last
    if (!view) return undefined
    const run = this.running ? this.running.record.view() : view.run
    return { ...view, recent: [...view.recent], logs: [...view.logs], ...(run ? { run } : {}) }
  }

  isRunning(): boolean {
    return this.running !== undefined
  }

  /** Whether this task was started by the running routine (if so, its end needn't wake the model). */
  owns(taskId: string): boolean {
    return this.running?.owned.has(taskId) === true
  }

  /**
   * An event arrives for a task nobody knows, in the short while the routine is calling a tool: most likely that very
   * call started the task and the "started" reply just hasn't been processed (when a task ends right after starting,
   * or things are briefly busy here, the reply and the event arrive together).
   * It is held here first and true is returned; once the call returns (by then it is known which task it started),
   * the event goes back to the agent unchanged (deps.redeliver): the agent passes the routine's own on to taskEnded
   * and handles others as usual.
   */
  hold(ev: RoutineTaskEvent): boolean {
    const run = this.running
    if (!run || run.calling === 0) return false
    run.held.push(ev)
    return true
  }

  /** Returns the held events to the agent. */
  private release(run: Running): void {
    for (const ev of run.held.splice(0)) this.deps.redeliver(ev)
  }

  /** Passed on by the agent: a task the routine started has ended. */
  taskEnded(task: TaskInfo): void {
    const run = this.running
    if (!run || !run.owned.has(task.id)) return
    const waiter = run.waiters.get(task.id)
    if (waiter) waiter(task)
    else run.finished.set(task.id, task)
  }

  /**
   * Starts a routine. Returns error when one is already running. Returns right after starting; the program runs in
   * the background.
   */
  start(code: string, opts: { name?: string; minutes?: number } = {}): { view: RoutineView; minutes: number; asked?: number } | { error: string } {
    if (this.running) return { error: `routine ${this.running.view.id} ("${this.running.view.name}") is still running: wait for it, or stop it with stop_routine` }
    const given = typeof this.deps.limits === 'function' ? this.deps.limits() : (this.deps.limits ?? {})
    const limits: RoutineLimits = { ...DEFAULT_ROUTINE_LIMITS, ...given }
    // It gets the duration it asks for, up to the maximum the owner set
    if (opts.minutes !== undefined) limits.wallMs = Math.min(limits.maxWallMs, Math.max(1, opts.minutes) * 60_000)
    const id = `r${this.seq++}`
    const view: RoutineView = { id, name: (opts.name ?? '').trim().slice(0, 60) || id, status: 'running', startedAt: this.deps.now(), calls: 0, actions: 0, recent: [], logs: [], limitMs: limits.wallMs }
    const run: Running = {
      view,
      abort: new AbortController(),
      limits,
      failures: 0,
      timer: setTimeout(() => this.finish(run, 'limit', `it ran for ${Math.round(limits.wallMs / 60_000)} minutes, the time it was given`, ranFull(Math.round(limits.wallMs / 60_000))), limits.wallMs),
      waiters: new Map(),
      owned: new Set(),
      finished: new Map(),
      calling: 0,
      held: [],
      ended: false,
      record: new RunRecorder({ log: this.deps.log, now: () => this.deps.now(), ...(this.deps.runs ? { store: this.deps.runs } : {}) }, { id, kind: 'routine', name: view.name, code }),
      stamps: [],
      startedMono: performance.now(),
    }
    this.running = run
    view.run = run.record.view()
    this.deps.log.add({ kind: 'info', text: _('Routine {{id}} ({{name}}) started running in the background.', { id, name: view.name }), detail: code, source: 'routine', runId: id, run: view.run })
    void this.deps.design
      .run(code, {
        timeoutMs: limits.computeMs,
        background: true,
        hooks: {
          signal: run.abort.signal,
          onCall: (call) => this.call(run, call),
          onWait: (ms) => this.wait(run, ms),
          onLog: (text) => {
            run.record.logLine(text)
            view.logs.push(clip(text, LOG_LINE_CHARS))
            if (view.logs.length > LOGS_KEPT) {
              view.logsDropped = (view.logsDropped ?? 0) + view.logs.length - LOGS_KEPT
              view.logs.splice(0, view.logs.length - LOGS_KEPT)
            }
          },
          onLogFull: () => {
            view.logFull = this.deps.design.logChars
          },
        },
        valueChars: this.resultMax(),
      })
      .then(
        (result) => this.programEnded(run, result),
        (e: unknown) => this.finish(run, 'failed', `the program could not be run: ${errorText(e)}`, _('the program could not be run: {{error}}', { error: errorText(e) })),
      )
    const minutes = Math.round(limits.wallMs / 60_000)
    return { view: this.view()!, minutes, ...(opts.minutes !== undefined && opts.minutes > minutes ? { asked: opts.minutes } : {}) }
  }

  /**
   * The task that had to be canceled when the routine stopped has been canceled (or that failed). The brain waits for
   * this before exiting, so the connection doesn't close before the request has gone out.
   */
  whenCanceled(): Promise<void> {
    return this.canceling
  }

  /**
   * Stops the running routine (at the model's or the owner's request). reason is for the model (English), said for
   * the owner (their language). Returns false when none is running.
   */
  stop(reason: string, said: string): boolean {
    const run = this.running
    if (!run) return false
    this.finish(run, 'stopped', reason, said)
    return true
  }

  private resultMax(): number {
    return this.deps.maxResultChars?.() ?? DEFAULT_RESULT_MAX_CHARS
  }

  // ── The program calling tools ──

  private async call(run: Running, call: ProgramCall): Promise<ProgramCallResult> {
    const { view, limits } = run
    if (run.ended) return { ok: false, text: 'the routine has been stopped' }
    // Rate limit: when this second's calls are used up, wait until the next one is allowed (not an error; to the
    // program the step is just a little slower)
    await this.pace(run)
    if (run.ended) return { ok: false, text: 'the routine has been stopped' }
    const n = ++view.calls
    const input = compactJson(call.input, 200)
    const since = this.deps.now()
    view.current = { tool: call.name, input, since }
    run.record.waiting(call.name, call.input)

    let started: TaskInfo | undefined
    const ctx: ToolContext = {
      ...this.deps.context((task) => {
        started = task
        run.owned.add(task.id)
      }),
      routine: `${view.id} (${view.name})`,
    }
    // A routine can't run programs or start routines; every other tool takes the same path as when the model calls it
    // itself
    let res: ToolResult
    run.calling++
    try {
      res = ROUTINE_BLOCKED_TOOLS.includes(call.name)
        ? { content: `${call.name} cannot be called from inside a routine`, isError: true }
        : await runTool(this.deps.tools, ctx, call.name, call.input, { maxResultChars: this.resultMax() })
    } finally {
      run.calling--
    }
    // Task events held during the call: by now it is known which task it started
    if (run.calling === 0) this.release(run)
    let result: ProgramCallResult = { ok: res.isError !== true, text: res.content, ...('data' in res && res.data !== undefined ? { data: res.data } : {}) }
    let taskId: string | undefined
    const task = started as TaskInfo | undefined
    if (task && res.isError !== true) {
      // It started a task: wait for it to finish and use the task's outcome as the result of this call
      taskId = task.id
      view.actions++
      view.current.taskId = task.id
      const final = task.state === 'done' || task.state === 'failed' || task.state === 'canceled' ? task : await this.waitForTask(run, task.id)
      run.owned.delete(task.id)
      if (final) {
        result = { ok: final.state === 'done', text: formatTask(final), data: dataForPrograms(taskFiltersWritten({ task: final.id, state: final.state, ...(final.result ? { result: final.result } : {}), ...(final.error ? { error: final.error } : {}) })) }
        // Someone else canceled the task (the owner on the panel, or the model by starting another): that means the
        // routine should stop
        if (final.state === 'canceled' && !run.ended) this.finish(run, 'stopped', `its task ${final.id} (${final.type}) was canceled by someone else`, _('its task {{id}} ({{type}}) was canceled by someone else', { id: final.id, type: final.type }))
      } else {
        result = { ok: false, text: 'the routine was stopped while this task was running' }
      }
    }
    const line = result.text.split('\n')[0] ?? ''
    // Every step goes in full into this run's record; the conversation log has only the summary and the failures
    run.record.call({ n, tool: call.name, input: call.input, ok: result.ok, text: result.text, ms: this.deps.now() - since, ...(taskId ? { task: taskId } : {}) })
    keepLast(view.recent, CALLS_KEPT, { n, tool: call.name, input, ok: result.ok, result: clip(line, 200), ms: this.deps.now() - since, ...(taskId ? { taskId } : {}) })
    delete view.current
    run.failures = result.ok ? 0 : run.failures + 1
    if (run.failures >= limits.failuresInARow && !run.ended) this.finish(run, 'limit', `${run.failures} tool calls failed in a row; the last: ${clip(line, 200)}`, _('{{count}} tool calls failed in a row; the last: {{line}}', { count: run.failures, line: clip(line, 200) }))
    return result
  }

  /**
   * The program waits a while by itself (wait, setTimeout). This counts toward the total duration (the minutes given
   * this time) but not toward the program's own computing time; it isn't a tool call, so it isn't rate-limited and
   * doesn't count toward "failures in a row". A wait longer than the time left is refused on the spot, stating how
   * much is left (otherwise the routine would be stopped mid-wait and the program would have no chance to wrap up).
   * When the routine is stopped, a wait in progress ends too.
   */
  private async wait(run: Running, ms: number): Promise<{ ok: boolean; text: string }> {
    if (run.ended) return { ok: false, text: 'the routine has been stopped' }
    const said = `${secondsText(ms)} s`
    const left = run.limits.wallMs - (performance.now() - run.startedMono)
    if (ms > left) {
      const text = `wait(${secondsText(ms)}): this routine may run ${Math.round(run.limits.wallMs / 60_000)} minute(s) in all and about ${Math.max(0, Math.floor(left / 1000))} s of that are left, so it would be stopped during this wait. Wait less, or have the program return what it has done (start_routine takes "minutes" for a longer run)`
      run.record.waited({ ms, ok: false, text })
      return { ok: false, text }
    }
    const since = this.deps.now()
    const current = { tool: 'wait', input: said, since }
    run.view.current = current
    run.record.waiting('wait', said)
    const finished = await new Promise<boolean>((resolve) => {
      const stopped = (): void => {
        clearTimeout(timer)
        resolve(false)
      }
      const timer = setTimeout(() => {
        run.abort.signal.removeEventListener('abort', stopped)
        resolve(true)
      }, ms)
      run.abort.signal.addEventListener('abort', stopped, { once: true })
    })
    if (run.view.current === current) delete run.view.current
    if (!finished) {
      run.record.waited({ ms, ok: false, text: 'the routine was stopped while it waited' })
      return { ok: false, text: 'the routine was stopped while it waited' }
    }
    run.view.waits = { count: (run.view.waits?.count ?? 0) + 1, ms: (run.view.waits?.ms ?? 0) + ms }
    run.record.waited({ ms, ok: true })
    return { ok: true, text: `waited ${said}` }
  }

  /**
   * Rate limit: when the calls in the last second have reached the maximum, wait until the earliest of them is a full
   * second old.
   */
  private async pace(run: Running): Promise<void> {
    const perSecond = Math.max(1, Math.floor(run.limits.callsPerSecond))
    for (;;) {
      const now = performance.now()
      while (run.stamps.length > 0 && now - run.stamps[0]! >= 1000) run.stamps.shift()
      if (run.stamps.length < perSecond || run.ended) break
      await new Promise((resolve) => setTimeout(resolve, Math.max(1, 1000 - (now - run.stamps[0]!))))
    }
    run.stamps.push(performance.now())
  }

  /** Waits for a task to end. Returns undefined when the routine is stopped. */
  private waitForTask(run: Running, id: string): Promise<TaskInfo | undefined> {
    const already = run.finished.get(id)
    if (already) {
      run.finished.delete(id)
      return Promise.resolve(already)
    }
    return new Promise((resolve) => {
      let poll: NodeJS.Timeout | undefined
      const done = (task: TaskInfo | undefined): void => {
        clearInterval(poll)
        run.waiters.delete(id)
        run.abort.signal.removeEventListener('abort', stopped)
        resolve(task)
      }
      const stopped = (): void => done(undefined)
      run.waiters.set(id, done)
      run.abort.signal.addEventListener('abort', stopped, { once: true })
      // Doesn't wait forever if an event is lost: ask for the task list every so often
      poll = setInterval(() => {
        this.deps.bridge.taskList(this.deps.botName()).then(
          (list) => {
            const ended = (list.recent ?? []).find((t) => t.id === id)
            if (ended && run.waiters.has(id)) done(ended)
          },
          () => {},
        )
      }, TASK_POLL_MS)
    })
  }

  // ── Ending ──

  private programEnded(run: Running, result: ProgramRun): void {
    if (run.ended) return
    const o = result.outcome
    if (result.saved.length > 0) run.view.drafts = result.saved.map((d) => d.name)
    if (o.logDropped > 0) run.view.logLost = o.logDropped
    if (o.status === 'ok' && o.unawaited !== undefined) run.view.unawaited = o.unawaited
    if (o.status === 'ok' && o.unawaitedCalls !== undefined) run.view.unawaitedCalls = o.unawaitedCalls
    if (o.status === 'ok') {
      if (o.value !== undefined) run.view.value = o.value
      if (o.valueLength !== undefined) run.view.valueLength = o.valueLength
      return this.finish(run, 'done', 'the program finished', _('the program ran to its end'))
    }
    if (o.status === 'error') {
      const where = o.error.line !== undefined ? ` at line ${o.error.line}` : ''
      const error = `${o.error.name}: ${o.error.message}`
      return this.finish(run, 'failed', `the program failed${where}: ${error}`, o.error.line !== undefined ? _('the program failed at line {{line}}: {{error}}', { line: o.error.line, error }) : _('the program failed: {{error}}', { error }))
    }
    if (o.status === 'timeout') return this.finish(run, 'limit', `the program itself computed for more than ${run.limits.computeMs / 1000} s (waiting for tools is not counted): look for a loop that never ends`, _('the program itself computed for more than {{seconds}} s (time spent waiting for tools does not count)', { seconds: run.limits.computeMs / 1000 }))
    if (o.status === 'stopped') return this.finish(run, 'stopped', 'it was stopped', _('it was stopped'))
    if (o.status === 'memory') return this.finish(run, 'failed', 'the program used too much memory', _('the program used too much memory'))
    if (o.status === 'output') return this.finish(run, 'failed', 'the program produced too much output', _('the program produced too much output'))
    this.finish(run, 'failed', o.detail ?? 'the sandbox process ended unexpectedly', o.detail !== undefined ? _('something went wrong in the sandbox: {{detail}}', { detail: o.detail }) : _('the sandbox process running the program ended unexpectedly'))
  }

  private finish(run: Running, status: RoutineStatus, ending: string, said: string): void {
    if (run.ended) return
    run.ended = true
    clearTimeout(run.timer)
    const view = run.view
    view.status = status
    view.ending = ending
    view.endingText = said
    view.endedAt = this.deps.now()
    const task = view.current?.taskId
    delete view.current
    run.abort.abort()
    if (this.running === run) this.running = undefined
    this.last = view
    run.record.end(status === 'running' ? 'stopped' : status, ending, view.value)
    view.run = run.record.view()
    this.release(run)
    // When it stopped, a task it started was still running in the game: cancel it (a program that finished by itself
    // never gets here with a task)
    if (task !== undefined && status !== 'done') {
      this.canceling = this.deps.cancelTask(task).catch((e: unknown) => {
        if (!(e instanceof BridgeError)) this.deps.log.add({ kind: 'error', text: _('Routine {{id}} could not cancel its task {{task}} when it stopped: {{error}}', { id: view.id, task, error: errorText(e) }) })
      })
    }
    this.deps.ended({ ...view, recent: [...view.recent], logs: [...view.logs] })
  }
}

/** The ending said when a routine used up the minutes it was given. */
function ranFull(minutes: number): string {
  return minutes === 1 ? _('ran for the full minute it was given') : _('ran for the full {{minutes}} minutes it was given', { minutes })
}

/** Milliseconds → seconds, without decimals for whole numbers. */
function secondsText(ms: number): string {
  return String(Math.round(ms / 100) / 10)
}

const STATUS_WORDS: Record<RoutineStatus, string> = { running: 'is running', done: 'finished', failed: 'FAILED', stopped: 'was STOPPED', limit: 'was STOPPED at a limit' }

/**
 * Puts a routine's situation into text (English, for the model): its state, how far it got, the last few steps, the
 * program's log.
 */
export function describeRoutine(view: RoutineView, now: number): string {
  const lines: string[] = []
  const took = Math.max(0, Math.round(((view.endedAt ?? now) - view.startedAt) / 1000))
  const waited = view.waits ? `, ${view.waits.count} wait(s) of its own (${secondsText(view.waits.ms)} s in all)` : ''
  lines.push(`Routine ${view.id} ("${view.name}") ${STATUS_WORDS[view.status]}${view.ending && view.status !== 'running' ? `: ${view.ending}` : ''}. ${view.calls} tool call(s), ${view.actions} task(s)${waited}, ${took} s ${view.status === 'running' ? 'so far' : 'in all'}.`)
  if (view.current) lines.push(`Now waiting for: ${view.current.tool} ${view.current.input}${view.current.taskId ? ` (task ${view.current.taskId})` : ''}, for ${Math.round((now - view.current.since) / 1000)} s.`)
  if (view.status === 'running') {
    if (view.limitMs !== undefined) {
      const endsAt = view.startedAt + view.limitMs
      const leftSec = Math.max(0, Math.round((endsAt - now) / 1000))
      const leftText = leftSec < 90 ? `${leftSec} s` : `${Math.round(leftSec / 60)} min`
      lines.push(`You hear by yourself when it ends (or when it calls report with to: "work"), at the latest at ${clockTime(endsAt)} when its ${Math.round(view.limitMs / 60_000)}-minute time limit runs out (${leftText} left).`)
    } else {
      lines.push('You hear by yourself when it ends (or when it calls report with to: "work").')
    }
  }
  if (view.value !== undefined) {
    // When the return value is too long only its beginning is given: state the full length, how much was given, and
    // how to get the rest
    lines.push(
      view.valueLength !== undefined && view.valueLength > view.value.length
        ? `It returned (CUT: this is only the first ${view.value.length} of ${view.valueLength} characters, the most a returned value holds. To get the rest, have the program return less: the fields it needs from r.data, or a summary): ${view.value}`
        : `It returned: ${view.value}`,
    )
  }
  if (view.drafts && view.drafts.length > 0) lines.push(`It saved draft(s): ${view.drafts.join(', ')}.`)
  if (view.unawaited !== undefined) lines.push(unawaitedNote(view.unawaited, view.unawaitedCalls))
  if (view.recent.length > 0) {
    // Only the first line of each call's result is kept, and with many calls only the last few
    lines.push(`Last ${view.recent.length}${view.calls > view.recent.length ? ` of ${view.calls}` : ''} call(s), the first line of each result:`)
    for (const c of view.recent) lines.push(`- #${c.n} ${c.tool} ${c.input} → ${c.ok ? '' : 'FAILED: '}${c.result}`)
  }
  if (view.logs.length > 0) {
    const earlier = view.logsDropped ?? 0
    lines.push(`Its log (last ${view.logs.length}${earlier > 0 ? ` of ${view.logs.length + earlier}` : ''} line(s)${earlier > 0 ? '; the earlier ones are not kept' : ''}):`, ...view.logs.map((l) => `  ${l}`))
  }
  // The log is full: the lines above aren't the last thing it said
  if (view.logFull !== undefined) {
    lines.push(`  … (its log is full: a program's log holds ${view.logFull} characters in all, so ${view.logLost !== undefined ? `${view.logLost} line(s)` : 'the lines'} it logged after this point were cut short or dropped)`)
  }
  return lines.join('\n')
}

/** How many of the running routine's last log lines are shown in the work line's "[Current state]". */
const STATE_LOGS_SHOWN = 5

/**
 * Short summary of the work line's running routine for its "[Current state]" each turn: state, how long, deadline,
 * what it is waiting for, and its last few log lines. Empty when no routine is running.
 */
export function routineStateLines(view: RoutineView, now: number): string {
  if (view.status !== 'running') return ''
  const spent = spentText(now - view.startedAt)
  const head =
    view.limitMs !== undefined
      ? _('Your routine {{id}} ({{name}}) is running ({{calls}} tool calls, {{tasks}} tasks, {{spent}} so far; until {{until}} at the latest, and its outcome and log wake you when it ends):', {
          id: view.id,
          name: view.name,
          calls: view.calls,
          tasks: view.actions,
          spent,
          until: clockTime(view.startedAt + view.limitMs),
        })
      : _('Your routine {{id}} ({{name}}) is running ({{calls}} tool calls, {{tasks}} tasks, {{spent}} so far; its outcome and log wake you when it ends):', {
          id: view.id,
          name: view.name,
          calls: view.calls,
          tasks: view.actions,
          spent,
        })
  const lines = [head]
  if (view.current) {
    const step = `${view.current.tool} ${view.current.input}${view.current.taskId ? ` (task ${view.current.taskId})` : ''}`
    lines.push(`  ${_('Now waiting for: {{step}} ({{seconds}} s).', { step, seconds: Math.max(0, Math.round((now - view.current.since) / 1000)) })}`)
  }
  if (view.logs.length > 0) {
    const tail = view.logs.slice(-STATE_LOGS_SHOWN)
    lines.push(`  ${_('Last log lines:')}`, ...tail.map((l) => `    ${l}`))
  }
  return lines.join('\n')
}
