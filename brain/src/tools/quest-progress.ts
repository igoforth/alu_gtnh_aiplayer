// Quest book progress (which quests a player completed) has to be asked from the server: quest.progress.
// The answer is kept for a little while: within a turn the model often lists chapters, searches quests and looks at
// details one after another, and needn't ask each time.

import type { BridgeApi } from '../bridge/api.ts'
import { normalizeQuestId } from '../packdata/index.ts'

/** How long progress is kept. When a player has just handed in a quest, it sees that after at most this long. */
export const QUEST_PROGRESS_TTL_MS = 20_000

export interface PlayerQuestProgress {
  /**
   * false: the server has never seen this player (they have never been online), so there is no progress to speak of.
   */
  known: boolean
  /** ids of completed quests. */
  done: ReadonlySet<string>
  /** ids of quests that are completed with rewards not claimed yet. */
  unclaimed: ReadonlySet<string>
  /** ids of quests done before that can be done over and are waiting to be (a body too old to say gives none). */
  again: ReadonlySet<string>
}

export class QuestProgressCache {
  private readonly bridge: BridgeApi
  private readonly now: () => number
  private readonly ttlMs: number
  private readonly kept = new Map<string, { at: number; value: PlayerQuestProgress }>()

  constructor(bridge: BridgeApi, now: () => number = Date.now, ttlMs = QUEST_PROGRESS_TTL_MS) {
    this.bridge = bridge
    this.now = now
    this.ttlMs = ttlMs
  }

  /**
   * Forgets the progress kept for this player: the bot has just pressed a button in the quest book, and the next time
   * has to ask afresh.
   */
  forget(player: string): void {
    this.kept.delete(player.toLowerCase())
  }

  /** Throws a BridgeError when it can't be asked (failures aren't cached). */
  async get(player: string): Promise<PlayerQuestProgress> {
    const key = player.toLowerCase()
    const now = this.now()
    for (const [k, entry] of this.kept) if (now - entry.at >= this.ttlMs) this.kept.delete(k)
    const hit = this.kept.get(key)
    if (hit) return hit.value
    const res = await this.bridge.questProgress(player)
    const idSet = (v: unknown): Set<string> => new Set(Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string').map(normalizeQuestId) : [])
    const value: PlayerQuestProgress = { known: res.known !== false, done: idSet(res.completed), unclaimed: idSet(res.unclaimed), again: idSet(res.repeatable) }
    if (this.ttlMs > 0) this.kept.set(key, { at: now, value })
    return value
  }
}
