// Programs the model writes: run_program (runs to its end within the turn; looks things up, computes, draws drafts)
// and the three tools of background routines (start_routine, routine_status, stop_routine; agent/routine.ts runs
// them). What a program can use is in script/prelude.js, described for the model in the "programs" manual and for
// maintainers in docs/SCRIPTS.md.

import { DesignBusyError, PROGRAM_TIMEOUT_MAX_MS } from '../design/index.ts'
import type { ProgramRun } from '../design/index.ts'
import { errorText, firstLine } from '../util.ts'
import { savedDraftLines, workspace } from './design.ts'
import { compactJson } from './format.ts'
import { int, must, obj, str } from './schema.ts'
import { DEFAULT_RESULT_MAX_CHARS, fail } from './types.ts'
import type { Tool, ToolResult } from './types.ts'

export const PROGRAM_MAX_CHARS = 20_000
/**
 * The highest value the schema allows for start_routine's minutes parameter (seven days); the real limit is the one
 * the owner set on the panel.
 */
export const ROUTINE_MINUTES_SCHEMA_MAX = 7 * 24 * 60
/**
 * The longest a run_program program may take, including the time it waits for query results (the model's turn is
 * waiting for it).
 */
export const PROGRAM_WALL_MAX_MS = 90_000

function programFailure(run: ProgramRun, timeoutMs: number): string {
  const o = run.outcome
  switch (o.status) {
    case 'error': {
      const e = o.error
      const where = e.line !== undefined ? ` at line ${e.line}${e.column !== undefined ? `, column ${e.column}` : ''}` : ''
      const lines = [`The program failed${where}: ${e.name}: ${e.message}`]
      if (e.source) lines.push(e.source)
      if (e.frames && e.frames.length > 0) lines.push(`Call stack${e.frames.length >= 6 ? ' (innermost 6 frames)' : ''}: ${e.frames.join('; ')}`)
      lines.push('No draft was saved. Fix the program and run it again.')
      return lines.join('\n')
    }
    case 'timeout':
      return `The program was stopped: it ran longer than ${timeoutMs / 1000} s. No draft was saved. Look for a loop that never ends, or do less work per run (a longer "timeout" is allowed, up to ${PROGRAM_TIMEOUT_MAX_MS / 1000} s).`
    case 'memory':
      return 'The program was stopped: it used too much memory. No draft was saved. Keep less in memory at once (smaller arrays, a smaller blueprint or image).'
    case 'output':
      return 'The program was stopped: it produced too much output. No draft was saved. Log less, and save smaller or simpler drafts.'
    case 'stopped':
      return `The program was stopped before it finished: a program run this way may take ${PROGRAM_WALL_MAX_MS / 1000} s in all, waiting for tool results and in wait() included. No draft was saved. Do less in one run, or run it in the background with start_routine.`
    case 'crashed':
      return `The program could not be run: ${o.detail ?? 'the sandbox process ended unexpectedly'}. No draft was saved.`
    case 'ok':
      return ''
  }
}

/**
 * About how many characters the note "the return value was cut" takes: subtracted first when working out how much
 * room is left for the return value.
 */
const CUT_NOTE_CHARS = 360

/**
 * Writes the value a program returned as the part shown to the model. total is its original length, room is how much
 * still fits into this result.
 * When it doesn't fit, only the beginning is given, stating how many characters there are in all, how many were given
 * and how to get the rest. Cutting it silently would make the model take half a result for the whole.
 */
export function returnedText(value: string, total: number, room: number, limit: string): string {
  if (total <= value.length && value.length <= room) return `Returned: ${value}`
  const shown = value.slice(0, Math.max(0, room))
  return (
    `Returned (CUT: this is only the first ${shown.length} of ${total} characters; ${limit}. ` +
    `To get the rest, return less at a time: pick the fields you need from r.data, narrow the tool call with its own filters or its page argument, or return a later slice of the text): ${shown}`
  )
}

/**
 * The sentence after the log when a program's log is full. dropped is the number of entries that weren't kept (or of
 * which only the beginning was).
 */
export function logFullNote(dropped: number, logChars: number): string {
  return `… (the log is full: it holds ${logChars} characters in all, so ${dropped} log line(s) after this point were cut short or dropped. Log less, or return what you need)`
}


/**
 * A program ran to its end while tool calls it made had no result yet (it didn't await them): what that means and
 * what to write. Not said of a program that failed: there the calls it was awaiting are cut off too.
 */
export function unawaitedNote(count: number, calls: readonly string[] = []): string {
  const which = calls.length > 0 ? ` (${calls.join('; ')}${count > calls.length ? `; and ${count - calls.length} more` : ''})` : ''
  return `${count} tool call(s) had no result yet when the program ended${which}, so it never saw what they gave: put await before every tool(...).`
}

/** How many of a program's failed tool calls are named in its result. */
const FAILED_CALLS_SHOWN = 3

export const runProgramTool: Tool = {
  name: 'run_program',
  description:
    'Run a JavaScript program you write, in a sandbox, and get its result in this turn: it looks many things up at once with await tool(name, input) (query tools only; it starts no tasks), calculates, draws blueprint drafts, reads image pixels. The code is the body of an async function; "return" a value to see it. Details: programs manual; drawing drafts: design manual.',
  inputSchema: obj({
    code: must(str('The program: JavaScript statements (the body of an async function). No import or require.', { maxLength: PROGRAM_MAX_CHARS })),
    timeout: int('Seconds it may compute before it is stopped (default 10).', { min: 1, max: PROGRAM_TIMEOUT_MAX_MS / 1000 }),
  }),
  async run(ctx, i: { code: string; timeout?: number }): Promise<ToolResult | string> {
    const design = workspace(ctx)
    let run: ProgramRun
    const timeoutMs = (i.timeout ?? 10) * 1000
    // How much of the return value is given at most: follows the "limit for a single tool result" setting, as much as
    // the model sees when calling a tool directly
    const resultMax = ctx.maxResultChars?.() ?? DEFAULT_RESULT_MAX_CHARS
    // The tool calls it made: how many, and which failed (the program may have gone on without looking)
    let calls = 0
    const failed: string[] = []
    // The whole program, waiting for results and its own waits included, has a total time limit and stops when it is
    // reached: the model's turn is waiting for it
    const wall = new AbortController()
    const startedMono = performance.now()
    const wallTimer = setTimeout(() => wall.abort(), PROGRAM_WALL_MAX_MS)
    try {
      const query = ctx.queryFromProgram
      ctx.hooks.programStarted?.(i.code)
      run = await design.run(i.code, {
        timeoutMs,
        valueChars: resultMax,
        ...(ctx.programSlot !== undefined ? { slot: ctx.programSlot } : {}),
        hooks: {
          signal: wall.signal,
          onWait: (ms) => waitInTurn(ms, PROGRAM_WALL_MAX_MS - (performance.now() - startedMono), wall.signal, ctx.arrival?.()),
          ...(query
            ? {
                onCall: async (call) => {
                  calls++
                  const result = await query(call.name, call.input)
                  if (!result.ok) failed.push(`${call.name} ${compactJson(call.input, 120)} → ${firstLine(result.text, 200)}`)
                  return result
                },
              }
            : {}),
        },
      })
      ctx.hooks.programEnded?.({ ok: run.outcome.status === 'ok', note: run.outcome.status })
    } catch (e) {
      ctx.hooks.programEnded?.({ ok: false, note: errorText(e) })
      if (e instanceof DesignBusyError) return fail('Another program of yours is still running. Wait for it to finish.')
      throw e
    } finally {
      clearTimeout(wallTimer)
    }
    const o = run.outcome
    const out: string[] = []
    if (o.status === 'ok') out.push(`The program finished in ${(o.durationMs / 1000).toFixed(1)} s.`)
    else out.push(programFailure(run, timeoutMs))
    // A failed call doesn't fail the program, so a program that didn't look at r.ok returns as if all went well: the
    // result says how many failed, and which
    if (failed.length > 0) {
      const shown = failed.slice(-FAILED_CALLS_SHOWN)
      out.push(`${failed.length} of its ${calls} tool call(s) failed${failed.length > shown.length ? ` (the last ${shown.length})` : ''}:`, ...shown.map((line) => `- ${line}`))
    }
    if (o.logs.length > 0 || o.logDropped > 0) {
      out.push(`Log:\n${o.logs.join('\n')}${o.logDropped > 0 ? `\n${logFullNote(o.logDropped, design.logChars)}` : ''}`)
    }
    if (o.status !== 'ok') return fail(out.join('\n'))
    if (o.unawaited !== undefined) out.push(unawaitedNote(o.unawaited, o.unawaitedCalls))
    if (o.value !== undefined) {
      // The whole result (with the log before it) stays within the limit: the part of the return value that doesn't
      // fit is cut here with a note, rather than leaving it to the outer layer to cut in the middle
      const total = o.valueLength ?? o.value.length
      const used = out.reduce((n, part) => n + part.length + 1, 0) + 'Returned: '.length
      const fits = total <= o.value.length && used + o.value.length <= resultMax
      const room = fits ? o.value.length : resultMax - used - CUT_NOTE_CHARS
      out.push(returnedText(o.value, total, room, `one result holds at most ${resultMax} characters${out.length > 1 ? ', the log above included' : ''}`))
    } else if (o.logs.length === 0 && run.saved.length === 0 && run.rejected.length === 0) {
      out.push('It returned nothing and logged nothing: end the program with "return <value>" to see a result.')
    }
    out.push(...savedDraftLines(ctx, design, run))
    return out.join('\n')
  },
}

/**
 * A wait inside a run_program program (wait, setTimeout): allowed as long as it ends within the time the program has
 * left; one that wouldn't is refused on the spot, saying how much is left, so the program isn't stopped mid-wait.
 * Also yields early as soon as a new waking event arrives for the line so urgent messages are not held up.
 */
function waitInTurn(ms: number, leftMs: number, signal: AbortSignal, arrival?: AbortSignal): Promise<{ ok: boolean; text: string }> {
  const seconds = Math.round(ms / 100) / 10
  if (ms > leftMs) {
    return Promise.resolve({
      ok: false,
      text: `wait(${seconds}): this program runs inside your turn and may take ${PROGRAM_WALL_MAX_MS / 1000} s in all, of which about ${Math.max(0, Math.floor(leftMs / 1000))} s are left. Wait less; for longer waits run the program in the background with start_routine, or end your turn (a task that ends wakes you, and set_reminder wakes you after the minutes you give)`,
    })
  }
  return new Promise((resolve) => {
    const done = (res: { ok: boolean; text: string }): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', stopped)
      arrival?.removeEventListener('abort', arrived)
      resolve(res)
    }
    const stopped = (): void => done({ ok: false, text: 'the program was stopped while it waited' })
    const arrived = (): void => done({ ok: false, text: 'wait ended early: a new event arrived for you to handle after this step' })
    const timer = setTimeout(() => done({ ok: true, text: `waited ${seconds} s` }), ms)
    if (signal.aborted) stopped()
    else if (arrival?.aborted) arrived()
    else {
      signal.addEventListener('abort', stopped, { once: true })
      arrival?.addEventListener('abort', arrived, { once: true })
    }
  })
}

export const startRoutine: Tool = {
  name: 'start_routine',
  description:
    'Start a JavaScript program that runs in the background and acts: it calls your tools with await tool(name, input), and a tool that starts a task returns when the task has ended; await wait(seconds) pauses it. There is no limit on how many calls it makes. The library functions listed under run_program can be called here too. It returns at once; you are woken with its log when it finishes, fails or is stopped. Details: routines manual.',
  inputSchema: obj({
    code: must(str('The program: JavaScript statements (the body of an async function).', { maxLength: PROGRAM_MAX_CHARS })),
    name: str('A few words saying what it does (shown to your owner).', { maxLength: 60 }),
    minutes: int('Stop it if it has not finished after this many minutes. The default and the longest allowed are set by your owner; the result says how long it may run.', { min: 1, max: ROUTINE_MINUTES_SCHEMA_MAX }),
  }),
  async run(ctx, i: { code: string; name?: string; minutes?: number }): Promise<ToolResult | string> {
    if (!ctx.routines) return fail('Routines are not set up on this brain.')
    const res = ctx.routines.start(i.code, { ...(i.name !== undefined ? { name: i.name } : {}), ...(i.minutes !== undefined ? { minutes: i.minutes } : {}) })
    return 'error' in res ? fail(res.error) : res.started
  },
}

export const routineStatus: Tool = {
  name: 'routine_status',
  description: 'How your routine is doing: running or how it ended, the step it is waiting for, its last tool calls and its log.',
  inputSchema: obj({}),
  async run(ctx) {
    if (!ctx.routines) return fail('Routines are not set up on this brain.')
    return ctx.routines.status() ?? 'No routine has been started since the brain came up.'
  },
}

export const stopRoutine: Tool = {
  name: 'stop_routine',
  description: 'Stop your running routine and cancel the task it is waiting for. What it already did stays done.',
  inputSchema: obj({}),
  async run(ctx) {
    if (!ctx.routines) return fail('Routines are not set up on this brain.')
    return ctx.routines.stop() ? 'The routine was stopped. Where it stopped and its log come to you as an event.' : 'No routine is running.'
  },
}

