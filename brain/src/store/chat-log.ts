// Recent chat: what others said (public chat, whispers, messages from the panel), what it said itself, and what it
// wrote to the owner on the panel, along with where the speaker stood and what they pointed at.
// The work line doesn't listen to people directly and checks the original words itself in this record (the library
// function recent_chat, read-only); the talk line can also look back after its history has been compacted.
// The activity log has chat too, but without position and pointing, and it scrolls by mixed with other entries. Only
// the most recent messages are kept here, in chat-log.json.

import path from 'node:path'
import type { PlayerView } from '../bridge/protocol.ts'
import { JsonFile } from './json-file.ts'
import { isRecord } from '../util.ts'

export interface ChatLine {
  time: number
  /**
   * chat: public chat; whisper: someone whispered to it; panel: sent by the owner on the panel; said: what it said in
   * public chat; whispered: a whisper it sent; replied: text the talk line wrote (not in the game, only for the owner
   * on the panel: the reply when the owner speaks from the panel).
   */
  kind: 'chat' | 'whisper' | 'panel' | 'said' | 'whispered' | 'replied'
  /** The speaker (its own name when it speaks itself; "owner (panel)" for messages from the panel). */
  who: string
  text: string
  /** whispered: to whom. */
  to?: string
  /** Where the speaker stood, which way they faced and what they pointed at (only when the body provides it). */
  speaker?: PlayerView
}

export const CHAT_LOG_KEEP = 300

function parse(raw: unknown): ChatLine[] {
  if (!Array.isArray(raw)) return []
  const out: ChatLine[] = []
  for (const l of raw) {
    if (!isRecord(l) || typeof l.time !== 'number' || typeof l.who !== 'string' || typeof l.text !== 'string') continue
    if (l.kind !== 'chat' && l.kind !== 'whisper' && l.kind !== 'panel' && l.kind !== 'said' && l.kind !== 'whispered' && l.kind !== 'replied') continue
    out.push(l as unknown as ChatLine)
  }
  return out.slice(-CHAT_LOG_KEEP)
}

export class ChatLog {
  private readonly file: JsonFile<ChatLine[]> | undefined
  private lines: ChatLine[] = []

  /** Without dataDir everything stays in memory (for tests). */
  constructor(dataDir?: string) {
    if (dataDir) {
      this.file = new JsonFile<ChatLine[]>(path.join(dataDir, 'chat-log.json'), parse, { throttleMs: 500 })
      this.lines = [...this.file.get()]
    }
  }

  add(line: ChatLine): void {
    this.lines.push(line)
    if (this.lines.length > CHAT_LOG_KEEP) this.lines.splice(0, this.lines.length - CHAT_LOG_KEEP)
    this.file?.set([...this.lines])
  }

  /**
   * The most recent messages, in time order. since: only those after this moment; player: only those by this person
   * (ignoring case).
   * matched is how many match in total (when only the last limit are given, the caller uses it to state how many
   * weren't).
   */
  recent(opts: { since?: number; limit?: number; player?: string } = {}): { lines: ChatLine[]; matched: number; kept: number } {
    const who = opts.player?.toLowerCase()
    const all = this.lines.filter((l) => (opts.since === undefined || l.time >= opts.since) && (who === undefined || l.who.toLowerCase() === who))
    const limit = Math.max(1, opts.limit ?? 30)
    return { lines: all.slice(Math.max(0, all.length - limit)), matched: all.length, kept: this.lines.length }
  }

  /** Saves what hasn't been written yet before exiting. */
  flush(): void {
    this.file?.flush()
  }
}
