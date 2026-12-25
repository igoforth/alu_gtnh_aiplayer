// What a model's context window allows. A model's settings may say how many tokens its context holds (contextWindow);
// a model that does not say is taken to have room for the configured limits as they stand (the defaults assume
// hundreds of thousands of tokens). Every number here follows from the window alone, so a smaller window makes the
// same machinery run smaller: the history is compacted earlier, the handoff note is shorter, a tool result is cut
// shorter, and the call that writes the note reads less at a time. The configured limits are upper bounds: a window
// never raises one.
//
// A window is needed for a local server because most of them do not refuse a request that is too long: Ollama drops
// the oldest messages and answers from what is left (docs.ollama.com/context-length, read 2026-12-23), so the brain has
// to stay inside the window by its own count.

import { HARD_LIMIT_SHARE, SEGMENT_MAX_CHARS, SEGMENT_MIN_CHARS, SUMMARY_OUTPUT_TOKENS, estimateTokens, usableGauge } from './compaction.ts'
import type { ContextGauge } from './compaction.ts'
import type { GenerateRequest } from '../llm/index.ts'

/** Kept free for the model's reply when its settings give no output limit. */
export const REPLY_RESERVE_TOKENS = 4096
/** The reply is never given more than this share of the window. */
const REPLY_SHARE_MAX = 0.25
/** One tool result may take up to this share of the window. */
const RESULT_SHARE = 1 / 8
/** A tool result is never cut below this many characters on account of the window. */
const RESULT_MIN_CHARS = 2000
/** The call that writes a handoff note reads up to this share of the window as transcript at a time. */
const SEGMENT_SHARE = 0.5
/** The estimate of the context is characters ÷ 3 (compaction.ts). */
const CHARS_PER_TOKEN = 3

/** What a model's settings say about its context. */
export interface ModelWindow {
  contextWindow?: number | undefined
  maxOutputTokens?: number | undefined
}

export interface WindowLimits {
  /** The history is compacted past this many tokens. */
  historyTokenThreshold: number
  /** A single tool result is cut to this many characters. */
  toolResultMaxChars: number
  /** The call that writes a handoff note reads this many characters of transcript at a time. */
  segmentChars: number
  /** The call that writes a handoff note is given this many output tokens at least. */
  summaryOutputTokens: number
  /** A request estimated above this many tokens does not fit the window; undefined when no window is set. */
  requestMax?: number
}

/** The room kept for the model's reply. */
export function replyReserve(window: number, maxOutputTokens: number | undefined): number {
  return Math.min(maxOutputTokens ?? REPLY_RESERVE_TOKENS, Math.floor(window * REPLY_SHARE_MAX))
}

/**
 * The limits a line runs with: the configured ones, held to what the model's window allows.
 * - The threshold: the context may reach HARD_LIMIT_SHARE times the threshold before a line waits for its handoff
 *   note, and that with the reply still has to fit, so the threshold is at most (window − reply) ÷ HARD_LIMIT_SHARE.
 *   The recent stretch that is kept, the size of the note and when a note is worth writing all follow the threshold
 *   (compaction.ts).
 * - A tool result: at most an eighth of the window.
 * - Writing the note: half the window of transcript at a time, and a quarter of the window of output at most.
 */
export function windowLimits(window: number | undefined, configured: { historyTokenThreshold: number; toolResultMaxChars: number }, maxOutputTokens?: number): WindowLimits {
  if (window === undefined) {
    return { historyTokenThreshold: configured.historyTokenThreshold, toolResultMaxChars: configured.toolResultMaxChars, segmentChars: SEGMENT_MAX_CHARS, summaryOutputTokens: SUMMARY_OUTPUT_TOKENS }
  }
  const reply = replyReserve(window, maxOutputTokens)
  return {
    historyTokenThreshold: Math.min(configured.historyTokenThreshold, Math.floor((window - reply) / HARD_LIMIT_SHARE)),
    toolResultMaxChars: Math.min(configured.toolResultMaxChars, Math.max(RESULT_MIN_CHARS, Math.floor(window * RESULT_SHARE * CHARS_PER_TOKEN))),
    segmentChars: Math.min(SEGMENT_MAX_CHARS, Math.max(SEGMENT_MIN_CHARS, Math.floor(window * SEGMENT_SHARE * CHARS_PER_TOKEN))),
    summaryOutputTokens: Math.min(SUMMARY_OUTPUT_TOKENS, Math.floor(window * REPLY_SHARE_MAX)),
    requestMax: window - reply,
  }
}

/**
 * Roughly how many tokens a request is: characters ÷ 3 over the prompt, the tool list and the messages, converted at
 * the ratio the model API last reported when there is one.
 */
export function requestTokens(req: Pick<GenerateRequest, 'system' | 'tools' | 'messages'>, gauge?: ContextGauge): number {
  const estimate = estimateTokens(req.system) + estimateTokens(req.tools) + estimateTokens(req.messages)
  const g = usableGauge(gauge)
  return g ? Math.round((estimate * g.inputTokens) / g.requestEstimate) : estimate
}
