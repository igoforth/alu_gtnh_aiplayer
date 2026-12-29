// One step of thinking, the same for the two lines and the helpers: a model call and the tool calls it asks for, each
// with its entries in the activity log.

import { _ } from '../i18n/agent.ts'
import { LlmError } from '../llm/index.ts'
import type { AssistantPart, GenerateRequest, GenerateResult, InputTransformation, LlmClient, Message, ToolCallPart, ToolResultPart, UserPart } from '../llm/index.ts'
import type { ActivityEntry, ActivityInput, ActivityLog, ActivityModelCall } from '../store/activity-log.ts'
import type { FeedbackToolCall } from '../store/feedback.ts'
import type { RunLogStore } from './run-log.ts'
import { RunRecorder } from './run-log.ts'
import { clip, compactJson } from '../tools/format.ts'
import { LEGACY_TOOLS, QUERY_TOOLS, callAsRun, noSuchToolInProgram, runTool } from '../tools/index.ts'
import type { ProgramToolResult, Tool, ToolContext, ToolHooks, ToolResult } from '../tools/index.ts'
import { defined, errorText, firstLine } from '../util.ts'
import type { BrainParts } from './parts.ts'

/** The activity log as one line or helper writes it: every entry says whose it is. */
export type OwnLog = Pick<ActivityLog, 'add' | 'update' | 'remove'>

/**
 * At most this many images are attached at once within a turn: when a new one is needed, the oldest is replaced by
 * placeholder text.
 * No image survives the end of the turn (see HistoryStore.appendTurn), so this only governs a single turn.
 */
export const LIVE_IMAGES_MAX = 4

/** How many recent tool calls a feedback book entry gets, and how much of each (the book trims further when saving). */
export const TRACE_CALLS_KEPT = 8
const TRACE_INPUT_CHARS = 400
const TRACE_RESULT_CHARS = 1500

// ── A model call ──

/** Format server-side input transformations (e.g. dropped thinking blocks) for the activity log. */
function inputTransformationsText(items: readonly InputTransformation[]): string {
  const summary = items.map((t) => `${t.type}${t.path ? ` at ${t.path}` : ''}${t.reason ? ` (${t.reason})` : ''}`).join(', ')
  return items.length === 1
    ? _('The model endpoint applied 1 input transformation: {{summary}}', { summary })
    : _('The model endpoint applied {{count}} input transformations: {{summary}}', { count: items.length, summary })
}

/** How a call that returned ended. */
function howItEnded(call: ActivityModelCall): string {
  const tools = call.toolCalls ?? 0
  switch (call.stop) {
    case 'tool_calls':
      return tools === 1 ? _('wants to call 1 tool') : _('wants to call {{count}} tools', { count: tools })
    case 'truncated':
      return _('cut off by the output limit')
    case 'end':
      return _('done talking')
    default:
      return _('ended')
  }
}

/** The one-line text of a model_call log entry. */
export function modelCallText(call: ActivityModelCall): string {
  const step = call.step ?? '?'
  const what = call.purpose === 'compact' ? _('Compacting history') : call.final ? _('Step {{step}} (wrap-up)', { step }) : _('Step {{step}}', { step })
  if (call.state === 'thinking') return _('{{what}}: the model is thinking…', { what })
  const seconds = _('{{seconds}} s', { seconds: ((call.ms ?? 0) / 1000).toFixed(1) })
  if (call.state === 'failed') return _('{{what}}: the model call failed ({{kind}}, {{seconds}}): {{error}}', { what, kind: call.errorKind ?? 'unknown', seconds, error: call.error ?? '' })
  if (call.state === 'halted') return _('{{what}}: stopped partway through thinking ({{seconds}})', { what, seconds })
  const cache = call.cacheReadTokens !== undefined && call.cacheReadTokens > 0 ? _(' ({{tokens}} from cache)', { tokens: call.cacheReadTokens }) : ''
  return _('{{what}}: {{seconds}}, {{input}}{{cache}} in / {{output}} out tokens, {{how}}', { what, seconds, input: call.inputTokens ?? '?', cache, output: call.outputTokens ?? '?', how: howItEnded(call) })
}

/** A model API error as one sentence: its kind, the HTTP status and the original words. */
export function llmErrorText(e: unknown): string {
  return e instanceof LlmError ? `${e.kind}${e.status !== undefined ? ` (HTTP ${e.status})` : ''}: ${e.message}` : errorText(e)
}

/** Active tool-call step that a `mayContinueStep` adapter may still be delivering parallel calls for. */
export interface ActiveStepLog {
  entryId: number
  call: ActivityModelCall
}

/** How long a `mayContinueStep` call waits before publishing a new "thinking…" log entry. */
const THINKING_DEFER_MS = 150

export interface CallWatcher {
  log: OwnLog
  /** The turn the call belongs to. */
  turn?: number | undefined
  /** Active tool-call step that may receive another parallel tool call (`result.sameStep`). */
  continuing?: ActiveStepLog | undefined
  /** Updated whenever a tool-call step settles or receives another parallel call. */
  onActiveStep?: ((step: ActiveStepLog | undefined) => void) | undefined
  /** The call is over; called before its log entry is updated. */
  settled(call: ActivityModelCall): void
  /**
   * What to say of a call that was aborted, which has a reason other than the model: undefined when it was halted (a
   * full stop, or a helper stopped), which is not an error.
   */
  aborted(): string | undefined
}

/**
 * Makes one model call. Each is one model_call entry in the conversation log: recorded when thinking starts (the panel
 * shows "thinking, step N") and changed in place to the outcome when it returns or fails (time, tokens, cache hits,
 * how it ended). When an adapter yields another parallel tool call from the preceding response (`result.sameStep`), it
 * folds into `continuing` instead of recording a separate 0-token step.
 */
export async function callModel(llm: LlmClient, req: GenerateRequest, begun: ActivityModelCall, { log, turn, continuing, onActiveStep, settled, aborted }: CallWatcher): Promise<GenerateResult> {
  const started = performance.now()
  const where = defined({ turn, step: begun.step })
  const deferThinking = llm.mayContinueStep === true && continuing !== undefined
  let entry: ActivityEntry | undefined = deferThinking ? undefined : log.add({ kind: 'model_call', ...where, text: modelCallText(begun), call: begun })
  const thinkingTimer = deferThinking
    ? setTimeout(() => {
        entry = log.add({ kind: 'model_call', ...where, text: modelCallText(begun), call: begun }, { persist: false })
      }, THINKING_DEFER_MS)
    : undefined
  const ensureEntry = (): ActivityEntry => {
    entry ??= log.add({ kind: 'model_call', ...where, text: modelCallText(begun), call: begun }, { persist: false })
    return entry
  }
  const settle = (end: Partial<ActivityModelCall>): ActivityModelCall => {
    const target = ensureEntry()
    const call: ActivityModelCall = { ...begun, ...end, ms: Math.round(performance.now() - started) }
    settled(call)
    const patch = { text: modelCallText(call), call, ...(call.state === 'failed' ? { isError: true } : {}) }
    // The entry has already scrolled out of memory (unlikely: a call takes only tens of seconds): log another one,
    // since the result must not be lost
    if (!log.update(target.id, patch, { persist: true })) {
      entry = log.add({ kind: 'model_call', ...where, ...patch })
    }
    return call
  }
  try {
    const result = await llm.generate(req)
    clearTimeout(thinkingTimer)
    const { stopReason, inputTransformations: changed } = result
    const toolCalls = result.message.content.filter((p) => p.type === 'tool_call').length
    if (result.sameStep && continuing !== undefined) {
      if (entry) log.remove(entry.id)
      const updated: ActivityModelCall = {
        ...continuing.call,
        toolCalls: (continuing.call.toolCalls ?? 0) + toolCalls,
        ...(result.usage.inputTokens > 0 ? { inputTokens: (continuing.call.inputTokens ?? 0) + result.usage.inputTokens } : {}),
        ...(result.usage.outputTokens > 0 ? { outputTokens: (continuing.call.outputTokens ?? 0) + result.usage.outputTokens } : {}),
        ...(result.usage.cacheReadTokens ? { cacheReadTokens: (continuing.call.cacheReadTokens ?? 0) + result.usage.cacheReadTokens } : {}),
      }
      const prevWhere = defined({ turn, step: updated.step })
      if (changed && changed.length > 0) log.add({ kind: 'info', ...prevWhere, text: inputTransformationsText(changed), detail: JSON.stringify(changed, null, 2) })
      const patch = { text: modelCallText(updated), call: updated }
      const entryId = log.update(continuing.entryId, patch, { persist: true }) ? continuing.entryId : log.add({ kind: 'model_call', ...prevWhere, ...patch }).id
      const next: ActiveStepLog = { entryId, call: updated }
      onActiveStep?.(next)
      return result
    }
    if (changed && changed.length > 0) log.add({ kind: 'info', ...where, text: inputTransformationsText(changed), detail: JSON.stringify(changed, null, 2) })
    const call = settle({
      state: 'done',
      model: result.model,
      ...result.usage,
      // Truncation is reported first (the tools it asked for don't run in that case); if there are tool calls, it is
      // asking for tools, whatever the API names the stop reason
      stop: stopReason === 'max_tokens' ? 'truncated' : toolCalls > 0 || stopReason === 'tool_use' ? 'tool_calls' : stopReason === 'end' ? 'end' : 'other',
      toolCalls,
    })
    onActiveStep?.(call.stop === 'tool_calls' ? { entryId: entry!.id, call } : undefined)
    return result
  } catch (e) {
    clearTimeout(thinkingTimer)
    const errorKind = e instanceof LlmError ? e.kind : 'unknown'
    const error = errorKind === 'aborted' ? aborted() : errorText(e)
    settle(error === undefined ? { state: 'halted', stop: 'halted' } : { state: 'failed', stop: 'error', errorKind, error })
    onActiveStep?.(undefined)
    throw e
  }
}

/**
 * Folds another parallel tool call (`result.sameStep`) and its results into the current step's `[..., assistant, user]`
 * message pair, keeping all `tool_result` parts ahead of any trailing user text or notes.
 */
export function appendToStepMessages(messages: Message[], assistantParts: readonly AssistantPart[], resultParts: readonly UserPart[]): void {
  const prevAssistant = messages.at(-2)
  const prevUser = messages.at(-1)
  if (prevAssistant?.role === 'assistant' && prevUser?.role === 'user') {
    prevAssistant.content.push(...assistantParts)
    let insertAt = 0
    while (insertAt < prevUser.content.length && prevUser.content[insertAt]!.type === 'tool_result') insertAt++
    prevUser.content.splice(insertAt, 0, ...resultParts)
  } else {
    messages.push({ role: 'assistant', content: [...assistantParts] }, { role: 'user', content: [...resultParts] })
  }
}

// ── A tool call ──

/** A call through use_tool is logged, judged and traced as the call it stands for, with the input as it is run. */
export function callMeant(tools: readonly Tool[], made: ToolCallPart): ToolCallPart {
  if (made.invalid) return made
  const { name, input } = callAsRun(tools, made.name, made.input)
  return { ...made, name, input }
}

/** The arguments of a call on one line; as the model wrote them when they were not JSON. */
export const argumentsText = (call: ToolCallPart, max: number): string => compactJson(call.invalid ? call.invalid.raw : call.input, max)

/** A call and the beginning of its result, as a feedback book entry shows it. */
export function callBrief(call: ToolCallPart, res: ToolResult, inputChars = TRACE_INPUT_CHARS, resultChars = TRACE_RESULT_CHARS): FeedbackToolCall {
  return { tool: call.name, input: argumentsText(call, inputChars), result: res.content.slice(0, resultChars), ...(res.isError ? { isError: true } : {}) }
}

export interface StepTools {
  log: OwnLog
  where: { turn?: number; step: number }
  tools: readonly Tool[]
  ctx: ToolContext
  /** The reply that asked for the calls was cut off by the output limit. */
  cutOff: boolean
  pictures?: BrainParts['pictures'] | undefined
}

/** Why a call can't be run as it is; undefined when it can. */
function unusable(call: ToolCallPart, cutOff: boolean): string | undefined {
  if (cutOff) return 'Not executed: your reply was cut off by the output length limit, so these arguments may be incomplete. Call the tool again with shorter arguments.'
  if (call.invalid) return `Not executed: the arguments were not valid JSON (${call.invalid.reason}). You sent: ${clip(call.invalid.raw, 300)}\nCall the tool again with valid JSON arguments.`
  return undefined
}

/** Whether a tool call asks to append a task behind the active queue rather than run after it finishes. */
export function isQueuedTaskCall(call: ToolCallPart): boolean {
  return typeof call.input === 'object' && call.input !== null && (call.input as { queue?: unknown }).queue === true
}

const NON_BODY_TOOLS = new Set<string>([
  'report',
  'recent_chat',
  'read_log',
  'todo',
  'remember',
  'forget',
  'set_reminder',
  'watch',
  'base_methods',
  'set_base_method',
  'list_manuals',
  'read_manual',
  'write_manual',
  'report_problem',
  'start_helper',
  'helper_status',
  'ask',
  'say',
  'whisper',
  'share_waypoint',
  'tell_work_line',
  'tell_worker',
  'work_line_status',
  'worker_status',
  'stop_work',
  'task_status',
  'cancel_task',
  'routine_status',
  'stop_routine',
  'publish_draft',
  'delete_draft',
  'summon',
  'roster',
  'find_tools',
])

const NON_WORLD_TOOLS = new Set<string>([
  ...NON_BODY_TOOLS,
  'find_item',
  'find_quests',
  'list_quest_lines',
  'read_guide',
  'total_materials',
  'planner',
  'production_plan',
  'list_designs',
  'list_blueprints',
  'list_drafts',
  'list_images',
  'view_image',
  'view_draft',
  'read_blueprint',
])

/**
 * Whether a tool call acts on the body or the game world (starting a task, opening/clicking a screen, typing at a
 * computer, pressing a mod key, running a command, starting a routine). When one fails in a multi-call step, remaining
 * calls in that step are skipped rather than run on broken preconditions.
 */
export function isBodyActionCall(call: ToolCallPart): boolean {
  if (QUERY_TOOLS.includes(call.name) || NON_BODY_TOOLS.has(call.name)) return false
  const input = typeof call.input === 'object' && call.input !== null ? (call.input as Record<string, unknown>) : {}
  if (call.name === 'computer_edit') return input.command !== 'view'
  if (call.name === 'computer_screen') {
    return (typeof input.text === 'string' && input.text !== '') || (Array.isArray(input.keys) && input.keys.length > 0)
  }
  if (call.name === 'press_key') return typeof input.key === 'string' && input.key.trim() !== ''
  if (call.name === 'open_screen') return input.at !== undefined || input.entity !== undefined || input.item !== undefined
  return true
}

/**
 * Whether a tool call in a multi-call step depends on earlier task(s) started in the same step finishing first (any
 * non-queued body action, or a live world/inventory lookup). Brain-local records, relays, static packdata lookups, and
 * tasks explicitly marked `queue: true` do not block on an in-flight task.
 */
export function waitsForBatchTasks(call: ToolCallPart): boolean {
  if (isQueuedTaskCall(call)) return false
  return !NON_WORLD_TOOLS.has(call.name)
}

/**
 * Runs one tool call the model asked for, unless it is refused, and logs the call and its result. part is the result
 * as the model gets it; pictures names the copies kept of its images; entryId is the activity log entry of the result.
 */
export async function runToolCall(call: ToolCallPart, { log, where, tools, ctx, cutOff, pictures }: StepTools, refused?: string): Promise<{ res: ToolResult; part: ToolResultPart; entryId: number; touchedBridge: boolean; pictures?: string[] }> {
  // Panel log: when it fits on one line, no "details" are attached
  const text = argumentsText(call, 160)
  const detail = call.invalid?.raw ?? (text.endsWith('…') ? JSON.stringify(call.input, null, 2) : undefined)
  log.add({ kind: 'tool_call', ...where, source: 'model', who: call.name, text, ...defined({ detail }) })
  const refusal = refused ?? unusable(call, cutOff)
  let touchedBridge = false
  const watchedCtx: ToolContext = refusal !== undefined ? ctx : { ...ctx, bridge: ctx.bridge.watching(() => {}, () => { touchedBridge = true }) }
  // runTool also finds names that aren't in the list (library functions, old names merged away, image tools when the
  // model can't see images) and runs them as usual; what is the business of another line (speaking, moving the body,
  // recording things) isn't run, and the result says whose it is
  const res: ToolResult = refusal !== undefined ? { content: refusal, isError: true } : await runTool(tools, watchedCtx, call.name, call.input, defined({ maxResultChars: ctx.maxResultChars?.() }))
  const failed = res.isError ? { isError: true } : {}
  const entry: ActivityInput = { kind: 'tool_result', ...where, source: 'model', who: call.name, text: firstLine(res.content, 160), ...failed }
  if (entry.text !== res.content) entry.detail = res.content
  const images = res.images ?? []
  // Keep a copy of the image for the panel (the owner can see it even when the model can't)
  if (images.length > 0 && pictures) {
    try {
      entry.pictures = images.map((image) => pictures.save(image.data, image.blocks, image.mediaType))
      const scenes = entry.pictures.filter((_, n) => images[n]!.blocks !== undefined)
      if (scenes.length > 0) entry.scenes = scenes
    } catch (e) {
      log.add({ kind: 'error', ...where, text: _('The picture in the tool result could not be saved (the owner will not see it): {{error}}', { error: errorText(e) }) })
    }
  }
  const added = log.add(entry)
  const part: ToolResultPart = { type: 'tool_result', toolCallId: call.id, content: res.content, ...failed }
  if (res.toolReferences && res.toolReferences.length > 0) part.toolReferences = res.toolReferences
  // Images go only to models that can see them; they stay with this turn only and are replaced by a placeholder
  // sentence when stored in the history
  if (ctx.canSeeImages?.() && images.length > 0) part.images = images.map(({ label, mediaType, data }) => ({ label, mediaType, data: data.toString('base64') }))
  return { res, part, entryId: added.id, touchedBridge, ...defined({ pictures: entry.pictures }) }
}

// ── A run_program program ──

/**
 * The run_program programs of one line or helper, one at a time. The tools a program calls are logged together: one
 * summary entry plus the calls that failed, with every call in the program's own run record (run-log.ts).
 */
export class ProgramRuns {
  private readonly deps: { log: OwnLog; runLogs?: RunLogStore | undefined; now(): number; nextId(): string; tools: readonly Tool[]; reports?: boolean; toAct: string }
  private record: RunRecorder | undefined
  private calls = 0

  /**
   * reports: a program may also report to the talk line as it goes, which changes nothing in the game.
   * toAct: how the caller of the program gets something done, for the reply to a program that tries to act.
   */
  constructor(deps: ProgramRuns['deps']) {
    this.deps = deps
  }

  readonly hooks: Pick<ToolHooks, 'programStarted' | 'programEnded'> = {
    programStarted: (code) => {
      const { log, now, nextId, runLogs } = this.deps
      this.calls = 0
      this.record = new RunRecorder({ log, now, ...defined({ store: runLogs }) }, { id: nextId(), kind: 'program', name: '', code })
    },
    programEnded: (how) => {
      this.record?.end(how.ok ? 'done' : 'failed', how.note)
      this.record = undefined
    },
  }

  /** The caller ended while a program was running. */
  stop(ending: string): void {
    this.record?.end('stopped', ending)
  }

  /** A tool called inside a program: only lookup tools are allowed (and report, where it has it), by the same path as when the model calls one. */
  async query(name: string, input: unknown, ctx: ToolContext): Promise<ProgramToolResult> {
    const { record, deps } = this
    const n = ++this.calls
    const since = deps.now()
    record?.waiting(name, input)
    let out: ProgramToolResult
    if (QUERY_TOOLS.includes(name) || (name === 'report' && deps.reports)) {
      const res = await runTool(deps.tools, ctx, name, input, defined({ maxResultChars: ctx.maxResultChars?.() }))
      out = { ok: res.isError !== true, text: res.content, ...defined({ data: res.data }) }
    } else {
      // Lists the current names; old names that were merged away can still be called, they just aren't mentioned
      const lookups = QUERY_TOOLS.filter((query) => !LEGACY_TOOLS.some((old) => old.name === query))
      out = { ok: false, text: noSuchToolInProgram(name) ?? `${name} cannot be called from run_program: a program there can only look things up (${lookups.join(', ')})${deps.reports ? ' and report to the talk line (report)' : ''}. ${deps.toAct}` }
    }
    record?.call({ n, tool: name, input, ok: out.ok, text: out.text, ms: deps.now() - since })
    return out
  }
}
