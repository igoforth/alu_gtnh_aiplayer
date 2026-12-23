// History compaction. The history is stored by turn and compaction only cuts at turn boundaries, so tool calls and
// their results are never separated.
// At the end of a turn the context is measured (an estimate calibrated with the input tokens the model API reported),
// and only when it is over the line's threshold is anything done. There are two steps:
//   1. Tidy the old turns outside the most recent stretch first (no model call): shorten overlong tool results, and
//      remove the "current state" section at the head of each turn. That is how things looked when the turn started
//      and is long out of date, yet in a history that has run all morning it takes more room than the tool results.
//      In auto mode the first step isn't stored on its own (rewriting old turns in place would rewrite the whole
//      prompt cache and invalidate every later thinking signature); it is done only together with actually writing a
//      handoff note. In overflow and all modes the first step can still stand alone as a fallback.
//   2. If it is still large, replace a number of earlier turns with a "handoff note" (a model call without tools).
//      When what has to be replaced can't be read at once, it is folded in segment by segment, in order (existing
//      note + first segment → note, then + second segment → …), and no segment is dropped: the model writing the note
//      has to read everything it replaces.
// The most recent stretch (counted back from the newest up to a quarter of the threshold, at least two turns) stays
// unchanged: it is in use.
// This file only decides what a history is compacted into; whether that is written in the background or in place, and
// how it is swapped in afterwards, is in agent.ts.

import { N_, _, t } from '../i18n/agent.ts'
import { LANGUAGES, translator } from '../i18n/index.ts'
import { LlmError, stripAnthropicThinking, textOf } from '../llm/index.ts'
import type { GenerateResult, LlmClient, Message } from '../llm/index.ts'
import { LOG_KEEP_DAYS } from '../store/activity-log.ts'
import type { SummaryRange, Turn } from '../store/history.ts'
import { manualInText } from '../store/manuals.ts'
import { errorText } from '../util.ts'
import { promptText } from './prompt-text.ts'

/** Estimates tokens: characters / 3. */
export function estimateTokens(value: unknown): number {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return Math.ceil((text?.length ?? 0) / 3)
}

export function turnTokens(turn: Turn): number {
  return estimateTokens(turn.messages)
}

export function historyTokens(summary: string, turns: readonly Turn[]): number {
  return estimateTokens(summary) + turns.reduce((sum, t) => sum + turnTokens(t), 0)
}

/**
 * Real numbers for calibrating the estimate: the input tokens the API reported for this line's most recent model
 * call, and what "characters ÷ 3" gave for the same request.
 * "Characters ÷ 3" underestimates the content here (an English tool list, JSON and Chinese names mixed together), and
 * it doesn't count the prompt and the tool list.
 */
export interface ContextGauge {
  /** Input tokens the API reported (prompt and tool list included, cache reads and writes included). */
  inputTokens: number
  /** "Characters ÷ 3" for the same request: prompt + tool list + all messages. */
  requestEstimate: number
  /** How much of that is the prompt and the tool list (they are there every turn and aren't part of the history). */
  overheadEstimate: number
}

/**
 * When the reported number is wildly off the estimate (some relays report nothing, or nonsense), treat it as not
 * reported.
 */
const GAUGE_MIN_RATIO = 0.3
const GAUGE_MAX_RATIO = 8

/** Whether this calibration can be used: both numbers exist and their ratio is plausible. */
export function usableGauge(gauge: ContextGauge | undefined): ContextGauge | undefined {
  if (!gauge || !(gauge.inputTokens > 0) || !(gauge.requestEstimate > 0)) return undefined
  const ratio = gauge.inputTokens / gauge.requestEstimate
  return ratio >= GAUGE_MIN_RATIO && ratio <= GAUGE_MAX_RATIO ? gauge : undefined
}

/**
 * Roughly how large the context will be at this line's next model call (tokens): the prompt, the tool list, the
 * summary and the turns in the history.
 * With numbers from a most recent call: the input tokens the API reported for it, plus what the history has gained
 * (or lost to compaction) since, converted at the same ratio.
 * With no call on record yet, everything is "characters ÷ 3", counting only the summary and the turns.
 */
export function contextTokens(summary: string, turns: readonly Turn[], gauge?: ContextGauge): number {
  const g = usableGauge(gauge)
  if (!g) return historyTokens(summary, turns)
  return Math.round(((historyTokens(summary, turns) + g.overheadEstimate) * g.inputTokens) / g.requestEstimate)
}

/** How many characters an old tool result keeps (first step); the model writing the handoff note sees that much too. */
export const OLD_RESULT_MAX_CHARS = 2000
/** The most recent stretch has at least this many turns. */
export const KEEP_RECENT_TURNS = 2
/** The most recent stretch: this share of the threshold, counted back from the newest. Neither step touches it. */
export const RECENT_SHARE = 0.25
/** If the first step gets it below this share of the threshold, stop there and don't write a handoff note. */
export const TIDY_ENOUGH_SHARE = 0.7
/**
 * The second step compacts the context to about this share of the threshold: every compaction rewrites the whole
 * prompt cache, so it shouldn't reach the line again right away.
 */
export const TARGET_SHARE = 0.5
/**
 * When the part to be replaced by a handoff note is less than this share of the threshold, let it accumulate first
 * (otherwise a config whose threshold is smaller than the prompt plus tool list would write one every turn).
 */
export const MIN_FOLD_SHARE = 0.1
/**
 * Hard limit: while a handoff note is written in the background (and the line goes on taking turns), a context above
 * this multiple of the threshold stops that: at the end of a turn it waits for the background note before continuing,
 * or compacts in place if none is being written (as when not writing in the background). With thresholds of 240k and
 * 320k tokens this is 360k and 480k, still far from the model's one million.
 */
export const HARD_LIMIT_SHARE = 1.5

/**
 * Heading of the "current state" section in the message at the head of each turn (put together by composeTurnMessage
 * in context.ts).
 */
export const STATE_HEADING = N_('[Current state]')
/** The sentence left behind in an old turn when that section is removed. */
const STATE_DROPPED = N_('[The state snapshot from the start of this turn was taken out of the history: it showed how things were then and is long out of date. For the current state, see the section at the start of the latest turn.]')

/** A key's text in every language, the bot's current one first: a history written before a language change still reads. */
function everyLanguage(key: string): string[] {
  return [...new Set([t(key), ...LANGUAGES.map((lang) => translator('agent', lang)(key))])]
}

/** The note left where a turn's state section was taken out. */
export function stateDroppedNote(): string {
  return t(STATE_DROPPED)
}

/** Where the state section of a turn's opening text starts, in any language; -1 when it has none. */
function stateAt(text: string): number {
  for (const heading of everyLanguage(STATE_HEADING)) {
    const head = `${heading}\n`
    const at = text.startsWith(head) ? 0 : text.lastIndexOf(`\n\n${head}`)
    if (at >= 0) return at
  }
  return -1
}

/**
 * Removes the "current state" section from the opening message of turns before the last keepRecent ones and leaves a
 * sentence of explanation.
 * "Things you need to handle" and "what happened recently" stay: they are why the turn started. Returns how many
 * sections were removed.
 */
export function dropOldStates(turns: readonly Turn[], keepRecent: number = KEEP_RECENT_TURNS): { turns: Turn[]; dropped: number } {
  let dropped = 0
  const cutoff = Math.max(0, turns.length - keepRecent)
  const out = turns.map((turn, index) => {
    if (index >= cutoff) return turn
    const first = turn.messages[0]
    if (!first || first.role !== 'user') return turn
    let changed = false
    const content = first.content.map((p) => {
      if (p.type !== 'text') return p
      // The state is always the last section of this message
      const at = stateAt(p.text)
      if (at < 0) return p
      changed = true
      return { ...p, text: `${p.text.slice(0, at)}${at > 0 ? '\n\n' : ''}${stateDroppedNote()}` }
    })
    if (!changed) return turn
    dropped++
    return { ...turn, messages: [{ role: 'user' as const, content }, ...turn.messages.slice(1)] }
  })
  return { turns: out, dropped }
}

/**
 * Shortens overlong tool results in turns before the last keepRecent ones, stating the original length and that the
 * tool can be called again if needed. Returns a new array of turns; changed is false when nothing changed.
 * Only content is changed, not how calls and results pair up: what it called and with which arguments is all still
 * there.
 */
export function truncateOldToolResults(
  turns: readonly Turn[],
  keepRecent: number = KEEP_RECENT_TURNS,
  maxChars: number = OLD_RESULT_MAX_CHARS,
): { turns: Turn[]; changed: boolean; shortened: number } {
  let changed = false
  let shortened = 0
  const cutoff = Math.max(0, turns.length - keepRecent)
  const out = turns.map((turn, index) => {
    if (index >= cutoff) return turn
    let turnChanged = false
    const messages = turn.messages.map((m): Message => {
      if (m.role !== 'user') return m
      let messageChanged = false
      const content = m.content.map((p) => {
        if (p.type !== 'tool_result' || p.content.length <= maxChars) return p
        // Don't shorten what was already shortened (the sentence about it makes the text slightly longer than the
        // limit)
        if (SHORTENED_RE.test(p.content) && p.content.length <= maxChars + SHORTENED_NOTE_ROOM) return p
        messageChanged = true
        shortened++
        // Half a manual is of no use: replace all of it with one sentence, and it reads the manual again when needed
        // ("current state" no longer counts it as read either)
        const manual = manualInText(p.content)
        if (manual) {
          return { ...p, content: `[the text of manual "${manual.name}" was dropped from the history to save space; read_manual it again when you need it]` }
        }
        return { ...p, content: `${p.content.slice(0, maxChars)} …[older result shortened: it was ${p.content.length} chars, the first ${maxChars} are kept; call the tool again if you need the rest]` }
      })
      if (!messageChanged) return m
      turnChanged = true
      return { role: 'user', content }
    })
    if (!turnChanged) return turn
    changed = true
    return { ...turn, messages }
  })
  return { turns: out, changed, shortened }
}

const SHORTENED_RE = / …\[older result shortened: it was \d+ chars, the first \d+ are kept; call the tool again if you need the rest\]$/
/** Maximum length of the sentence appended when shortening. */
const SHORTENED_NOTE_ROOM = 140

/**
 * Decides how many turns from the start to replace: keep turns back from the newest until the estimate exceeds
 * keepTokens, and at least minKeepTurns turns. Returns the number of turns to replace (0 means it can't be compacted
 * further).
 */
export function chooseCut(turns: readonly Turn[], keepTokens: number, minKeepTurns = 1): number {
  let kept = 0
  let tokens = 0
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turnTokens(turns[i]!)
    if (kept >= minKeepTurns && tokens + t > keepTokens) break
    tokens += t
    kept++
  }
  return turns.length - kept
}

function clipText(text: string, max: number, room = 0): string {
  return text.length > max + room ? `${text.slice(0, max)}${_('… (originally {{length}} characters; these are the first {{kept}})', { length: text.length, kept: max })}` : text
}

/**
 * How many characters of transcript the model writing the handoff note reads at a time; more than that is split into
 * segments, one call each. If the API says it is too long, halve and try again.
 */
export const SEGMENT_MAX_CHARS = 240_000
/** If it is still too long when halved down to this, the segment counts as not written. */
export const SEGMENT_MIN_CHARS = 8_000
/** How many characters of a tool call's arguments are kept in the transcript for the model writing the handoff note. */
const TRANSCRIPT_ARGS_MAX_CHARS = 2000

/**
 * How text it wrote is labeled in the transcript: for the work line it is a thought; for the talk line it is only for
 * the owner on the panel (what it says in the game is say and whisper tool calls).
 * textSaidBefore: in talk line turns before this moment, written text was what it said in public chat (there was no
 * say yet).
 */
function textLabel(turn: Turn, talk: boolean, textSaidBefore: number | undefined): string {
  if (!talk) return _('Its thoughts')
  return textSaidBefore !== undefined && turn.startedAt < textSaidBefore ? _('What it said in public chat') : _('Text it wrote (only the owner sees it, on the panel)')
}

/**
 * Lays out one turn as lines for the model writing the handoff note. Text it wrote and the events that woke it are
 * given in full; arguments and results of tool calls keep two thousand characters each
 * (results were already cut to that length in the first step). label: how the text it wrote is labeled (textLabel).
 */
function transcriptLines(turn: Turn, label: string): string[] {
  const names = new Map<string, string>()
  const lines: string[] = []
  const called = _('It called a tool')
  const saw = _('What it saw')
  const sawImage = _('Image it saw')
  const dropped = everyLanguage(STATE_DROPPED)
  for (const m of turn.messages) {
    if (m.role === 'assistant') {
      for (const p of m.content) {
        if (p.type === 'text') lines.push(`[${label}] ${p.text}`)
        else if (p.type === 'tool_call') {
          names.set(p.id, p.name)
          lines.push(`[${called}] ${p.name} ${clipText(JSON.stringify(p.input ?? {}), TRANSCRIPT_ARGS_MAX_CHARS)}`)
        }
      }
    } else {
      for (const p of m.content) {
        // The sentence "the state snapshot was removed", left at the head of old turns by the first step, is for the
        // line itself; the model writing the note has no use for it
        if (p.type === 'text') lines.push(`[${saw}] ${dropped.reduce((text, note) => text.replace(note, ''), p.text).trimEnd()}`)
        else if (p.type === 'image') lines.push(`[${sawImage}] ${p.image.label}`)
        else {
          const tool = names.get(p.toolCallId) ?? ''
          const head = p.isError ? _('Tool result {{tool}} (error)', { tool }) : _('Tool result {{tool}}', { tool })
          lines.push(`[${head}] ${clipText(p.content, OLD_RESULT_MAX_CHARS, SHORTENED_NOTE_ROOM)}`)
        }
      }
    }
  }
  return lines
}

/**
 * One segment of the transcript: the text for the model writing the handoff note, and which turns are fully folded in
 * once this segment has been read.
 */
export interface TranscriptSegment {
  text: string
  /**
   * Number of turns read completely by the end of this segment (counting from the first turn being replaced). A turn
   * too long for one segment counts only at its last segment.
   */
  turnsDone: number
}

/**
 * Lays out turns as plain text for the model writing the handoff note, cut in order into segments of at most
 * maxChars. It contains no tool-call structures, so any provider's API can take it.
 * Segments are cut at turn boundaries where possible; a single turn longer than a segment (one with over a hundred
 * tool calls) is spread over several, with "(continued)" in the heading of the later ones; a single line longer than
 * a segment is cut as well. Nothing is lost: all segments together are the whole transcript being replaced.
 */
export function transcriptSegments(turns: readonly Turn[], maxChars: number = SEGMENT_MAX_CHARS, talk = false, textSaidBefore?: number): TranscriptSegment[] {
  const segments: TranscriptSegment[] = []
  let lines: string[] = []
  let size = 0
  let done = 0
  const flush = (): void => {
    if (lines.length === 0) return
    segments.push({ text: lines.join('\n'), turnsDone: done })
    lines = []
    size = 0
  }
  turns.forEach((turn, index) => {
    const head = _('=== Turn {{turn}} ===', { turn: turn.id })
    const again = _('=== Turn {{turn}} (continued) ===', { turn: turn.id })
    const body = transcriptLines(turn, textLabel(turn, talk, textSaidBefore))
    const whole = head.length + body.reduce((n, line) => n + line.length + 1, 0) + 1
    // This turn doesn't fit in the current segment: close that one first
    if (size > 0 && size + whole > maxChars) flush()
    if (lines.length > 0) lines.push('')
    lines.push(head)
    size += head.length + 2
    const room = Math.max(1, maxChars - again.length - 1)
    for (const line of body) {
      // One line is longer than a segment: cut it into pieces and add them one by one
      const pieces = line.length > room ? Array.from({ length: Math.ceil(line.length / room) }, (_, n) => line.slice(n * room, (n + 1) * room)) : [line]
      for (const piece of pieces) {
        // A single turn is over the limit: split it, and the next segment says it is a continuation
        if (size + piece.length + 1 > maxChars && lines.length > 1) {
          flush()
          lines.push(again)
          size = again.length + 1
        }
        lines.push(piece)
        size += piece.length + 1
      }
    }
    done = index + 1
  })
  flush()
  if (segments.length > 0) segments[segments.length - 1]!.turnsDone = turns.length
  return segments
}

/**
 * Maximum length of a handoff note in characters: the work line has to keep coordinates, containers, recipes it found
 * and things not yet restored; the talk line keeps what was said and agreed.
 */
export const SUMMARY_MAX_CHARS = { work: 20_000, talk: 10_000 } as const
/**
 * It also stays within this share of "the threshold converted to characters" (with a lower threshold configured, the
 * note shrinks along with it).
 */
export const SUMMARY_SHARE_OF_THRESHOLD = 0.15
const SUMMARY_MIN_CHARS = 300
/**
 * The call that writes a handoff note gets at least this many output tokens (draft plus body). If the model's config
 * gives more, that is used.
 */
export const SUMMARY_OUTPUT_TOKENS = 30_000
/**
 * The call that writes a handoff note waits at least this long: for reading well over a hundred thousand characters
 * and writing ten or twenty thousand, two minutes (the timeout of ordinary calls) isn't enough. A longer timeout in
 * the model's config is respected.
 */
export const SUMMARY_TIMEOUT_MS = 20 * 60_000

/** The limit for this line's handoff note (characters). */
export function summaryCap(threshold: number, talk: boolean): number {
  const byThreshold = Math.floor(threshold * 3 * SUMMARY_SHARE_OF_THRESHOLD)
  return Math.max(SUMMARY_MIN_CHARS, Math.min(talk ? SUMMARY_MAX_CHARS.talk : SUMMARY_MAX_CHARS.work, byThreshold))
}

/**
 * System prompt of the call that writes the handoff note, with this line's limit filled in ({{maxChars}}). The work
 * line's is prompts/<language>/handoff-work.md and the talk line's handoff-talk.md: the talk line only talks to
 * people and looks things up, and hands the doing to the work line, so what it keeps is what was said and agreed. The
 * sections are the checklist: every one must be there.
 */
export function summarySystem(talk: boolean, capChars: number): string {
  return promptText(talk ? 'handoff-talk' : 'handoff-work', { maxChars: capChars })
}

/**
 * Separates the draft from the body in the text the model returned. With tags: the body is inside <summary>, and the
 * draft is inside <analysis> (not stored, only logged).
 * Without tags the whole text is the body (with only the draft tag, everything outside the draft is the body).
 */
export function splitSummary(raw: string): { summary: string; analysis?: string } {
  const draft = /<analysis>([\s\S]*?)<\/analysis>/.exec(raw)
  const analysis = draft?.[1]?.trim()
  const open = raw.indexOf('<summary>')
  let summary: string
  if (open >= 0) {
    const close = raw.indexOf('</summary>', open)
    summary = raw.slice(open + '<summary>'.length, close >= 0 ? close : undefined)
  } else {
    summary = draft ? raw.replace(draft[0], '') : raw
  }
  return { summary: summary.trim(), ...(analysis ? { analysis } : {}) }
}

/**
 * What writing the handoff note cost in total: characters of transcript sent, tokens the API reported, and the time
 * waited.
 */
interface Spent {
  inputChars: number
  inputTokens: number
  outputTokens: number
  ms: number
}

/**
 * Makes one model call without tools that merges the existing note and one segment of events into a new note.
 * Failures are thrown to the caller: an API error, empty output, or stopping at the output limit (half a note must
 * not be stored as a note).
 */
async function summarizeSegment(
  llm: LlmClient,
  previousSummary: string,
  transcript: string,
  opts: { signal?: AbortSignal | undefined; talk: boolean; capChars: number; part?: { n: number; of: number }; roomy: boolean; outputTokens?: number | undefined; spent: Spent },
): Promise<{ summary: string; analysis?: string }> {
  const part = opts.part
  const heading = part && part.of > 1 ? _('[What happened next (part {{part}} of {{parts}})]', { part: part.n, parts: part.of }) : _('[What happened next]')
  const text =
    (previousSummary.trim().length > 0 ? `${_('[Existing handoff note]')}\n${previousSummary.trim()}\n\n` : '') +
    `${heading}\n${transcript}\n\n${_('Write <analysis> first, then the complete merged handoff note in <summary>.')}`
  opts.spent.inputChars += text.length
  const started = performance.now()
  let result: GenerateResult
  try {
    result = await llm.generate({
      system: summarySystem(opts.talk, opts.capChars),
      messages: [{ role: 'user', content: [{ type: 'text', text }] }],
      tools: [],
      ...(opts.roomy ? { minOutputTokens: opts.outputTokens ?? SUMMARY_OUTPUT_TOKENS } : {}),
      // It takes long to write, so the timeout is raised to twenty minutes; after a real timeout it isn't retried
      // unchanged (same input, same timeout, same outcome) and the segment counts as not written
      minTimeoutMs: SUMMARY_TIMEOUT_MS,
      noRetryOnTimeout: true,
      ...(opts.signal ? { signal: opts.signal } : {}),
    })
  } catch (e) {
    const waited = Math.round(performance.now() - started)
    opts.spent.ms += waited
    if (e instanceof LlmError && e.kind === 'timeout') throw new Error(`timed out: the model did not finish writing the record after ${Math.round(waited / 1000)} s (${e.message}); it was not tried again`)
    throw e
  }
  opts.spent.ms += Math.round(performance.now() - started)
  opts.spent.inputTokens += result.usage.inputTokens
  opts.spent.outputTokens += result.usage.outputTokens
  if (result.stopReason === 'max_tokens') throw new Error('the record was cut off by the output limit of the model (max_tokens), so it was not kept; raise the maximum output of this model')
  const out = splitSummary(textOf(result.message.content))
  if (out.summary.length === 0) throw new Error('the model returned an empty record')
  return out
}

export interface SummarizeOptions {
  signal?: AbortSignal | undefined
  /** This is the talk line's history. */
  talk?: boolean
  /** Talk line: in turns before this moment, the text it wrote was spoken in public chat (transcriptSegments). */
  textSaidBefore?: number | undefined
  /** Maximum characters per segment (default SEGMENT_MAX_CHARS). */
  segmentChars?: number | undefined
  /** The output tokens the writing call is given at least (default SUMMARY_OUTPUT_TOKENS). */
  outputTokens?: number | undefined
  /** Limit for the handoff note (characters). */
  capChars: number
}

export interface SummarizeResult {
  summary: string
  /** Number of turns folded in completely. */
  folded: number
  /** How many model calls were made (failed ones included). */
  calls: number
  error?: string
  /** The draft of each segment (only when it used the tags). */
  analysis: string[]
  /** How many characters it was shown in total (the existing note and the segments). */
  inputChars: number
  /** Input and output tokens the API reported, summed over the calls that succeeded. */
  usage: { inputTokens: number; outputTokens: number }
  /** Total wait for these calls (ms, failed ones included). */
  ms: number
}

/**
 * Merges the existing handoff note and a number of turns into a new note. When the events can't be read at once they
 * are folded in segment by segment, in order, one call per segment, with none dropped.
 * If the API says a segment is too long: halve the segment size and split again from the first turn not yet folded
 * in.
 * If a segment fails midway: what was folded in is kept (folded is the number of turns folded in completely, summary
 * is the note up to there) and error is the reason; if no segment was folded in, folded is 0 and summary is the
 * original one.
 */
export async function summarize(llm: LlmClient, previousSummary: string, turns: readonly Turn[], opts: SummarizeOptions): Promise<SummarizeResult> {
  const talk = opts.talk === true
  let segmentChars = opts.segmentChars ?? SEGMENT_MAX_CHARS
  let segments = transcriptSegments(turns, segmentChars, talk, opts.textSaidBefore)
  let at = 0
  let written = 0
  let summary = previousSummary
  let folded = 0
  let calls = 0
  // Whether the request asks for "at least this much output": some models can't take a number that large, in which
  // case their own config applies
  let roomy = true
  // When a turn is split over several segments and the first ones were folded in but a later one failed: go back to
  // the note as it was before this turn started (otherwise the same segments would be folded in twice next time)
  let atTurnBoundary = previousSummary
  const analysis: string[] = []
  const spent: Spent = { inputChars: 0, inputTokens: 0, outputTokens: 0, ms: 0 }
  const result = (error?: string): SummarizeResult => ({
    summary: error === undefined ? summary : atTurnBoundary,
    folded,
    calls,
    ...(error !== undefined ? { error } : {}),
    analysis,
    inputChars: spent.inputChars,
    usage: { inputTokens: spent.inputTokens, outputTokens: spent.outputTokens },
    ms: spent.ms,
  })
  while (at < segments.length) {
    const seg = segments[at]!
    let out: { summary: string; analysis?: string }
    try {
      calls++
      out = await summarizeSegment(llm, summary, seg.text, { signal: opts.signal, talk, capChars: opts.capChars, part: { n: written + 1, of: written + segments.length - at }, roomy, outputTokens: opts.outputTokens, spent })
    } catch (e) {
      const kind = e instanceof LlmError ? e.kind : undefined
      if (kind === 'context_length' && segmentChars > SEGMENT_MIN_CHARS) {
        segmentChars = Math.max(SEGMENT_MIN_CHARS, Math.floor(segmentChars / 2))
        summary = atTurnBoundary
        segments = transcriptSegments(turns.slice(folded), segmentChars, talk, opts.textSaidBefore).map((s) => ({ ...s, turnsDone: s.turnsDone + folded }))
        at = 0
        continue
      }
      if (kind === 'bad_request' && roomy) {
        roomy = false
        continue
      }
      return result(errorText(e))
    }
    summary = out.summary
    if (out.analysis !== undefined) analysis.push(out.analysis)
    written++
    at++
    if (seg.turnsDone > folded) {
      folded = seg.turnsDone
      atTurnBoundary = summary
    }
  }
  return result()
}

export interface CompactOptions {
  /** Compact only when the context is over this (tokens). */
  threshold: number
  llm: LlmClient
  signal?: AbortSignal
  /** This is the talk line's history: the handoff note is written around what was said and agreed. */
  talk?: boolean
  /** Talk line: in turns before this moment, the text it wrote was spoken in public chat (there was no say yet). */
  textSaidBefore?: number | undefined
  /**
   * How many characters of transcript the model writing the handoff note reads at a time (default SEGMENT_MAX_CHARS).
   */
  segmentChars?: number
  /**
   * The output tokens the call that writes the note is given at least (default SUMMARY_OUTPUT_TOKENS); less for a
   * model whose context is small.
   */
  outputTokens?: number
  /**
   * Numbers from this line's most recent model call, for calibrating sizes; without them everything is "characters ÷
   * 3".
   */
  gauge?: ContextGauge | undefined
  /**
   * auto (default): acts only over the threshold.
   * overflow: the model API said the context is too long. Ignores the threshold and compacts to about half of the
   * current size; if the note can't be written, the turns due for replacement are dropped.
   * all: ignores the threshold and writes everything except the most recent stretch into a handoff note (for "compact
   * now" on the panel and for trying out prompts).
   */
  mode?: 'auto' | 'overflow' | 'all'
  /**
   * Don't drop turns even when the note can't be written (used for background writing: dropping is reserved for when
   * the model says the context is too long).
   */
  noDrop?: boolean
  /**
   * About to call the model to write the note: which turns it replaces. Called once before the model call, and not at
   * all when only tidying.
   */
  onSummarize?: (range: TurnRange) => void
}

/** Which turns were replaced by a handoff note (or dropped). */
export type TurnRange = SummaryRange

export interface CompactResult {
  summary: string
  turns: Turn[]
  /**
   * What was done: nothing; truncated only tidied old turns (shortened results, removed old state); summarized wrote
   * a handoff note; dropped means the note failed and the context was badly over, so old turns were simply dropped.
   */
  action: 'nothing' | 'truncated' | 'summarized' | 'dropped'
  /** For summarized / dropped: how many turns were replaced (or dropped). */
  removedTurns: number
  error?: string
  /** What the first step changed while tidying old turns; absent when it changed nothing. */
  tidied?: { results: number; states: number; charsBefore: number; charsAfter: number }
  /** Which turns were folded into the handoff note this time. */
  folded?: TurnRange
  /** Which turns were dropped this time (without a note). */
  discarded?: TurnRange
  /** How many model calls writing the note took (failed ones included). */
  calls?: number
  /** The drafts it wrote before the note (one per segment, only when it used the tags). Not stored in the history. */
  analysis?: string[]
  /**
   * How many characters the model was shown in total while writing, the tokens the API reported (summed over the
   * successful calls), and the total wait (ms).
   */
  inputChars?: number
  usage?: { inputTokens: number; outputTokens: number }
  ms?: number
  /** Limit for the handoff note (characters). */
  capChars?: number
  /** How many turns the untouched most recent stretch has. */
  recentTurns: number
  /** Context size before and after (tokens, the number compared with the threshold). */
  tokensBefore: number
  tokensAfter: number
}

const rangeOf = (turns: readonly Turn[]): TurnRange | undefined => (turns.length > 0 ? { from: turns[0]!.id, to: turns[turns.length - 1]!.id, turns: turns.length } : undefined)
const charsOf = (turns: readonly Turn[]): number => turns.reduce((n, t) => n + JSON.stringify(t.messages).length, 0)

/** Earliest turn and message index that changed between `before` and `after` (relies on reference preservation). */
function earliestMutation(before: readonly Turn[], after: readonly Turn[]): { turnIndex: number; messageIndex: number } | undefined {
  const len = Math.min(before.length, after.length)
  for (let i = 0; i < len; i++) {
    if (before[i] === after[i]) continue
    const bm = before[i]!.messages
    const am = after[i]!.messages
    const mlen = Math.min(bm.length, am.length)
    for (let j = 0; j < mlen; j++) {
      if (bm[j] !== am[j]) return { turnIndex: i, messageIndex: j }
    }
    return { turnIndex: i, messageIndex: mlen }
  }
  return before.length === after.length ? undefined : { turnIndex: len, messageIndex: 0 }
}

/** Drop Anthropic thinking blocks starting at `(fromTurnIndex, fromMessageIndex)` onward. */
export function stripThinkingInTurns(turns: readonly Turn[], fromTurnIndex = 0, fromMessageIndex = 0): Turn[] {
  const start = Math.max(0, fromTurnIndex)
  let changed = false
  const out = turns.map((turn, index): Turn => {
    if (index < start) return turn
    const res = stripAnthropicThinking(turn.messages, index === start ? fromMessageIndex : 0)
    if (res.stripped === 0) return turn
    changed = true
    return { ...turn, messages: res.messages }
  })
  return changed ? out : [...turns]
}

export async function compactHistory(summary: string, turns: readonly Turn[], opts: CompactOptions): Promise<CompactResult> {
  const mode = opts.mode ?? 'auto'
  const talk = opts.talk === true
  const gauge = usableGauge(opts.gauge)
  // The factor from estimated to real tokens, and how much the prompt and tool list take (estimated)
  const scale = gauge ? gauge.inputTokens / gauge.requestEstimate : 1
  const overhead = gauge ? gauge.overheadEstimate : 0
  const size = (s: string, t: readonly Turn[]): number => Math.round((historyTokens(s, t) + overhead) * scale)
  const tokensBefore = size(summary, turns)
  if (mode === 'auto' && tokensBefore <= opts.threshold) {
    return { summary, turns: [...turns], action: 'nothing', removedTurns: 0, recentTurns: turns.length, tokensBefore, tokensAfter: tokensBefore }
  }
  // When the model says it is too long, the threshold itself may be set too high: work out how much to keep and how
  // far to compact from the current size
  const reference = mode === 'overflow' ? Math.min(opts.threshold, tokensBefore) : opts.threshold
  // The most recent stretch: neither step touches it
  const recent = turns.length - chooseCut(turns, (reference * RECENT_SHARE) / scale, KEEP_RECENT_TURNS)

  // First step: tidy old turns. Shorten overlong tool results and remove the long outdated state at the head
  // In auto mode the first step isn't stored on its own (so messages[0] isn't rewritten in place, which would rewrite
  // the cache and invalidate thinking signatures); it waits until the second step really writes a handoff note and is
  // done along with it.
  const charsBefore = charsOf(turns)
  let results = 0
  let states = 0
  let current: Turn[] = [...turns]
  const tidyUp = (keepRecent: number): void => {
    const shortened = truncateOldToolResults(current, keepRecent)
    const stripped = dropOldStates(shortened.turns, keepRecent)
    results += shortened.shortened
    states += stripped.dropped
    current = stripped.turns
  }
  const done = (action: CompactResult['action'], finalSummary: string, finalTurns: Turn[], more: Partial<CompactResult> = {}, withTidy = true): CompactResult => ({
    summary: finalSummary,
    turns: finalTurns,
    action,
    removedTurns: 0,
    ...(withTidy && (results > 0 || states > 0) ? { tidied: { results, states, charsBefore, charsAfter: charsOf(current) } } : {}),
    recentTurns: recent,
    tokensBefore,
    tokensAfter: size(finalSummary, finalTurns),
    ...more,
  })
  const untidied = (more: Partial<CompactResult> = {}): CompactResult => done('nothing', summary, [...turns], more, false)
  const tidiedOnly = (more: Partial<CompactResult> = {}): CompactResult => {
    const mutation = earliestMutation(turns, current)
    const cleaned = mutation ? stripThinkingInTurns(current, mutation.turnIndex, mutation.messageIndex + 1) : current
    return done(results > 0 || states > 0 ? 'truncated' : 'nothing', summary, cleaned, more)
  }
  if (mode !== 'auto') tidyUp(recent)

  // Second step: replace earlier turns with a handoff note, bringing the context to about half the threshold
  const capChars = summaryCap(opts.threshold, talk)
  const recordTokens = Math.ceil(Math.max(capChars, summary.length) / 3)
  const keepTokens = Math.max(0, reference * TARGET_SHARE - (overhead + recordTokens) * scale) / scale
  const cut = mode === 'all' ? current.length - recent : chooseCut(mode === 'auto' ? turns : current, keepTokens, recent)
  if (cut === 0) {
    // There is nothing left to replace outside the most recent stretch. When the model has already said it is too
    // long, the only option is to tidy inside that stretch too (leaving the newest turn alone at first, and including
    // it if that isn't enough)
    if (mode === 'overflow') {
      const sizeNow = size(summary, current)
      tidyUp(1)
      if (size(summary, current) >= sizeNow) tidyUp(0)
      return tidiedOnly()
    }
    return mode === 'auto' ? untidied() : tidiedOnly()
  }
  // Too little to replace: let it accumulate, it isn't worth rewriting the whole cache for
  if (mode === 'auto' && turns.slice(0, cut).reduce((n, t) => n + turnTokens(t), 0) * scale < opts.threshold * MIN_FOLD_SHARE) return untidied()
  if (mode === 'auto') tidyUp(recent)
  const old = current.slice(0, cut)

  opts.onSummarize?.(rangeOf(old)!)
  const wrote = await summarize(opts.llm, summary, old, { signal: opts.signal, talk, textSaidBefore: opts.textSaidBefore, segmentChars: opts.segmentChars, outputTokens: opts.outputTokens, capChars })
  const cost: Partial<CompactResult> = { calls: wrote.calls, capChars, inputChars: wrote.inputChars, usage: wrote.usage, ms: wrote.ms, ...(wrote.analysis.length > 0 ? { analysis: wrote.analysis } : {}) }
  if (wrote.error === undefined) {
    return done('summarized', wrote.summary, stripThinkingInTurns(current.slice(cut)), { removedTurns: cut, folded: rangeOf(old)!, ...cost })
  }
  // A segment failed midway: remove the turns already folded in and keep the rest
  const folded = old.slice(0, wrote.folded)
  const left = current.slice(wrote.folded)
  const partly: Partial<CompactResult> = { ...(folded.length > 0 ? { folded: rangeOf(folded)! } : {}), error: wrote.error, ...cost }
  // If it isn't too far over, keep them and try again next time; if what is left is still over twice the threshold
  // (or the model has said it is too long), it can't wait any longer, and the turns not folded in are dropped.
  if (mode === 'overflow' || (mode === 'auto' && opts.noDrop !== true && size(wrote.summary, left) > opts.threshold * 2)) {
    const lost = old.slice(wrote.folded)
    const gone = rangeOf(lost)!
    const note =
      gone.turns === 1
        ? _('(Turn {{turn}} was discarded because the history had grown too long; no handoff note could be written for it at the time. The original record is still in the activity log.)', { turn: gone.from })
        : _('(Turns {{from}} to {{to}}, {{n}} turns in all, were discarded because the history had grown too long; no handoff note could be written for them at the time. The original records are still in the activity log.)', { from: gone.from, to: gone.to, n: gone.turns })
    return done('dropped', wrote.summary.trim().length > 0 ? `${wrote.summary.trim()}\n${note}` : note, stripThinkingInTurns(current.slice(cut)), { removedTurns: cut, discarded: gone, ...partly })
  }
  if (folded.length > 0) return done('summarized', wrote.summary, stripThinkingInTurns(left), { removedTurns: folded.length, ...partly })
  return mode === 'auto' ? untidied(partly) : tidiedOnly(partly)
}

/**
 * The handoff note goes into this user message at the very start of the history. It opens with the full facts: which
 * turns it replaces and up to which turn it was written (all later turns are newer than it); the original text of
 * those turns is no longer in the conversation history but is still in the activity log, where read_log can go back
 * to it; notes and manuals aren't in this section. range is the span recorded in the history; old data has none, and
 * then it doesn't say which turns.
 */
export function summaryMessage(summary: string, range?: TurnRange): Message {
  let which: string
  if (range) {
    const turns = range.turns === 1 ? _('turn {{turn}} (a single turn)', { turn: range.from }) : _('turns {{from}} to {{to}} ({{n}} turns)', { from: range.from, to: range.to, n: range.turns })
    which = range.unknownBefore ? _('some earlier turns (exactly which was not recorded at the time), plus {{turns}}', { turns }) : turns
  } else {
    which = _('some earlier turns (exactly which was not recorded at the time)')
  }
  const after = range ? _('This note covers events up to the end of turn {{turn}}, and every turn that follows the note is newer.', { turn: range.to }) : _('Every turn that follows the note is newer.')
  const what = _(
    '[Handoff note for earlier history: what happened in {{which}} was replaced by the note below, and the original text of those turns is no longer in your conversation history. {{after}} What you looked up or saw then is not here unless this note mentions it; the original records are still in the activity log (stored by day, keeping the last {{days}} days that have entries), and read_log can page back through them by turn number, time or keyword. Your notes and manuals are not part of this note; they are always there.]',
    { which, after, days: LOG_KEEP_DAYS },
  )
  return { role: 'user', content: [{ type: 'text', text: `${what}\n${summary}` }] }
}

/** Joins the handoff note and the turns into the list of messages sent to the model. */
export function historyMessages(summary: string, turns: readonly Turn[], range?: TurnRange): Message[] {
  const out: Message[] = []
  if (summary.trim().length > 0) out.push(summaryMessage(summary, range))
  for (const t of turns) out.push(...t.messages)
  return out
}
