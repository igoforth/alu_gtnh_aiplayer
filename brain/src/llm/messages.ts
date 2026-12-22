// Tidying of the message list before a request, independent of the specific API.
// Both providers require alternating roles, tool results right after their tool calls, and no empty content.

import type { AssistantPart, ImageAttachment, Message, OpaquePart, ToolResultPart, UserPart } from './types.ts'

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
  let n = 0
  for (const m of messages) {
    if (m.role !== 'user') continue
    for (const p of m.content) n += p.type === 'image' ? 1 : p.type === 'tool_result' ? (p.images?.length ?? 0) : 0
  }
  return n
}

/** Whether an OpaquePart is an Anthropic signed thinking block (thinking / redacted_thinking). */
export function isAnthropicThinkingPart(part: OpaquePart): boolean {
  if (part.provider !== 'anthropic-messages' || typeof part.data !== 'object' || part.data === null) return false
  const t = (part.data as { type?: unknown }).type
  return t === 'thinking' || t === 'redacted_thinking'
}

/**
 * Drop Anthropic signed thinking blocks (thinking / redacted_thinking) from messages at or after `fromIndex`.
 * Signatures are bound to the exact preceding prefix (system, tools, and all earlier messages); when a message
 * is mutated or replaced, every thinking block after that point is invalid. Blocks before `fromIndex` are kept.
 * Returns the original array when nothing was removed.
 */
export function stripAnthropicThinking(messages: readonly Message[], fromIndex = 0): { messages: Message[]; stripped: number } {
  const start = Math.max(0, fromIndex)
  let stripped = 0
  let changed = false
  const out = messages.map((m, i): Message => {
    if (i < start || m.role !== 'assistant') return m
    const content = m.content.filter((p) => {
      if (p.type === 'opaque' && isAnthropicThinkingPart(p)) {
        stripped++
        return false
      }
      return true
    })
    if (content.length === m.content.length) return m
    changed = true
    return { role: 'assistant', content }
  })
  return { messages: changed ? out : (messages as Message[]), stripped }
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
  let firstChanged: number | undefined
  const out = messages.map((m, index): Message => {
    if (m.role !== 'user' || drop <= 0) return m
    let changed = false
    const content = m.content.map((p): UserPart => {
      if (drop <= 0) return p
      if (p.type === 'image') {
        drop--
        changed = true
        return { type: 'text', text: imagePlaceholder(p.image) }
      }
      if (p.type !== 'tool_result' || !p.images || p.images.length === 0) return p
      const gone = p.images.slice(0, drop)
      const left = p.images.slice(gone.length)
      drop -= gone.length
      changed = true
      const { images: _images, ...rest } = p
      const text = [...gone.map(imagePlaceholder), p.content].filter((t) => t.length > 0).join('\n')
      return left.length > 0 ? { ...rest, content: text, images: left } : { ...rest, content: text }
    })
    if (changed && firstChanged === undefined) firstChanged = index
    return changed ? { role: 'user', content } : m
  })
  return firstChanged === undefined ? out : stripAnthropicThinking(out, firstChanged + 1).messages
}

/** Replaces every image with placeholder text. */
export function withoutImages(messages: readonly Message[]): Message[] {
  return keepLatestImages(messages, 0)
}

function hasText(text: string): boolean {
  return text.trim().length > 0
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
  // 1. Filter
  const filtered: Message[] = []
  for (const m of messages) {
    if (m.role === 'assistant') {
      const content = m.content.filter((p) => {
        if (p.type === 'text') return hasText(p.text)
        if (p.type === 'opaque') return opts.keepOpaque(p)
        return true
      })
      if (content.length > 0) filtered.push({ role: 'assistant', content })
    } else {
      const content = m.content.filter((p) => (p.type === 'text' ? hasText(p.text) : true))
      if (content.length > 0) filtered.push({ role: 'user', content })
    }
  }

  // 2. Merge consecutive messages of the same role
  const merged: Message[] = []
  for (const m of filtered) {
    const last = merged[merged.length - 1]
    if (last && last.role === 'user' && m.role === 'user') {
      last.content = [...last.content, ...m.content]
    } else if (last && last.role === 'assistant' && m.role === 'assistant') {
      last.content = [...last.content, ...m.content]
    } else if (m.role === 'user') {
      merged.push({ role: 'user', content: [...m.content] })
    } else {
      merged.push({ role: 'assistant', content: [...m.content] })
    }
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
