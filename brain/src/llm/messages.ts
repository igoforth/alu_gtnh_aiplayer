// Tidying of the message list before a request, independent of the specific API.
// Both providers require alternating roles, tool results right after their tool calls, and no empty content.

import type { AssistantPart, ImageAttachment, Message, OpaquePart, ToolCallPart, ToolResultPart, UserMessage, UserPart } from './types.ts'
import { errorText, isRecord, replaced } from '../util.ts'

export interface NormalizeOptions {
  /** Decides whether an OpaquePart is kept (usually "was it produced by my kind of adapter"). */
  keepOpaque: (part: OpaquePart) => boolean
}

export const MISSING_RESULT_TEXT = 'No result was recorded for this tool call.'

/** The sentence left in place of an image that is no longer attached. */
export function imagePlaceholder(image: ImageAttachment): string {
  return `[picture seen earlier, no longer attached: ${image.label}. Ask for it again if you need to look at it once more.]`
}

/** How many images the messages carry in total. */
export function countImages(messages: readonly Message[]): number {
  return messages
    .flatMap((m) => (m.role === 'user' ? m.content : []))
    .reduce((n, p) => n + (p.type === 'image' ? 1 : p.type === 'tool_result' ? (p.images?.length ?? 0) : 0), 0)
}

/** A user message with its parts changed; the message itself when no part was. */
export function withContent(message: UserMessage, change: (part: UserPart) => UserPart): UserMessage {
  const content = replaced(message.content, change)
  return content === message.content ? message : { role: 'user', content }
}

/** Whether an OpaquePart is an Anthropic signed thinking block (thinking / redacted_thinking). */
export function isAnthropicThinkingPart(part: OpaquePart): boolean {
  return part.provider === 'anthropic-messages' && isRecord(part.data) && (part.data.type === 'thinking' || part.data.type === 'redacted_thinking')
}

/**
 * Drop Anthropic signed thinking blocks (thinking / redacted_thinking) from messages at or after `fromIndex`.
 * Signatures are bound to the exact preceding prefix (system, tools, and all earlier messages); when a message
 * is mutated or replaced, every thinking block after that point is invalid. Blocks before `fromIndex` are kept.
 * Returns the original array when nothing was removed.
 */
export function stripAnthropicThinking(messages: readonly Message[], fromIndex = 0): { messages: Message[]; stripped: number } {
  let stripped = 0
  const out = replaced(messages, (m, i): Message => {
    if (i < fromIndex || m.role !== 'assistant') return m
    const content = m.content.filter((p) => p.type !== 'opaque' || !isAnthropicThinkingPart(p))
    stripped += m.content.length - content.length
    return content.length === m.content.length ? m : { role: 'assistant', content }
  })
  return { messages: out, stripped }
}

/**
 * Keeps only the last keep images and replaces earlier ones with placeholder text (put at the very start of that
 * content, so it survives when old results are shortened).
 * Images are expensive, and the same one shouldn't be paid for in every request: before storing in the history all
 * are replaced with keep = 0, and within a turn only the most recent few are kept.
 * Once an image in a message is replaced, Anthropic thinking signatures after it no longer match the prefix, so they
 * are dropped too; earlier ones are kept.
 * Doesn't modify the arrays and objects passed in; returns them as they are when there is no image to replace.
 */
export function keepLatestImages(messages: readonly Message[], keep: number): Message[] {
  let drop = countImages(messages) - Math.max(0, keep)
  if (drop <= 0) return messages as Message[]
  const drawn = (p: UserPart): UserPart => {
    if (drop <= 0) return p
    if (p.type === 'image') {
      drop--
      return { type: 'text', text: imagePlaceholder(p.image) }
    }
    if (p.type !== 'tool_result' || !p.images || p.images.length === 0) return p
    const { images, ...rest } = p
    const gone = images.slice(0, drop)
    const left = images.slice(gone.length)
    drop -= gone.length
    const content = [...gone.map(imagePlaceholder), p.content].filter((t) => t.length > 0).join('\n')
    return { ...rest, content, ...(left.length > 0 ? { images: left } : {}) }
  }
  const out = replaced(messages, (m) => (m.role === 'user' ? withContent(m, drawn) : m))
  return stripAnthropicThinking(out, out.findIndex((m, i) => m !== messages[i]) + 1).messages
}

/** Replaces every image with placeholder text. */
export function withoutImages(messages: readonly Message[]): Message[] {
  return keepLatestImages(messages, 0)
}

/** The call of a tool whose arguments came as JSON text (none is an empty object); invalid when the text is not JSON. */
export function toolCall(id: string, name: string, raw: string): ToolCallPart {
  try {
    return { type: 'tool_call', id, name, input: raw.trim() === '' ? {} : JSON.parse(raw) }
  } catch (e) {
    return { type: 'tool_call', id, name, input: {}, invalid: { reason: errorText(e), raw } }
  }
}

/**
 * Returns a new message list that guarantees:
 * 1. OpaqueParts that shouldn't be replayed, empty text and empty messages have been dropped;
 * 2. consecutive messages of the same role are merged into one;
 * 3. every tool call has a result in the next user message (a missing one gets an error result); a tool result
 *    without a matching call becomes ordinary text;
 * 4. in user messages, tool results come before text and images.
 * Doesn't modify the arrays and objects passed in.
 */
export function normalizeMessages(messages: readonly Message[], opts: NormalizeOptions): Message[] {
  // 1. Filter, and 2. merge consecutive messages of the same role
  const kept = (p: AssistantPart | UserPart): boolean => (p.type === 'text' ? p.text.trim().length > 0 : p.type !== 'opaque' || opts.keepOpaque(p))
  const merged: Message[] = []
  for (const m of messages) {
    const content = (m.content as readonly (AssistantPart | UserPart)[]).filter(kept)
    if (content.length === 0) continue
    const last = merged.at(-1)
    if (last?.role === m.role) (last.content as (AssistantPart | UserPart)[]).push(...content)
    else merged.push({ role: m.role, content } as Message)
  }

  // 3. Pair up
  const out: Message[] = []
  let pendingCalls: string[] = [] // ids of calls in the previous assistant message with no result seen yet
  let allowed = new Set<string>() // ids of all calls in the previous assistant message
  const syntheticResults = (ids: string[]): ToolResultPart[] =>
    ids.map((id) => ({ type: 'tool_result', toolCallId: id, content: MISSING_RESULT_TEXT, isError: true }))

  for (const m of merged) {
    if (m.role === 'assistant') {
      if (pendingCalls.length > 0) {
        // No user message between two assistant ones (can't happen after merging); handled defensively
        out.push({ role: 'user', content: syntheticResults(pendingCalls) })
      }
      const ids = m.content.filter((p) => p.type === 'tool_call').map((p) => p.id)
      allowed = new Set(ids)
      pendingCalls = ids
      out.push(m)
      continue
    }
    const results: ToolResultPart[] = []
    const texts: UserPart[] = []
    const seen = new Set<string>()
    for (const p of m.content) {
      if (p.type === 'tool_result') {
        if (allowed.has(p.toolCallId) && !seen.has(p.toolCallId)) {
          seen.add(p.toolCallId)
          results.push(p)
        } else {
          // A result that matches no call can only be given as ordinary text; its images follow after it
          texts.push({ type: 'text', text: `[result of an earlier tool call ${p.toolCallId}]\n${p.content}` })
          for (const image of p.images ?? []) texts.push({ type: 'image', image })
        }
      } else {
        texts.push(p)
      }
    }
    const missing = pendingCalls.filter((id) => !seen.has(id))
    // 4. Results first, text after; results in the order of the calls
    const ordered = [...results, ...syntheticResults(missing)].sort(
      (a, b) => pendingCalls.indexOf(a.toolCallId) - pendingCalls.indexOf(b.toolCallId),
    )
    out.push({ role: 'user', content: [...ordered, ...texts] })
    pendingCalls = []
    allowed = new Set()
  }
  if (pendingCalls.length > 0) out.push({ role: 'user', content: syntheticResults(pendingCalls) })
  return out
}

export function textOf(parts: readonly (AssistantPart | UserPart)[]): string {
  return parts
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('\n')
}

type Part = AssistantPart | UserPart

/** What a wire format makes of each type of part; undefined leaves the part out. */
export type WireFormat<T> = { readonly [K in Part['type']]: (part: Extract<Part, { type: K }>) => T | undefined }

/** The parts in a wire format. */
export function inFormat<T>(format: WireFormat<T>, parts: readonly Part[]): T[] {
  const convert = (part: Part) => (format[part.type] as (part: Part) => T | undefined)(part)
  return parts.map(convert).filter((converted) => converted !== undefined)
}
