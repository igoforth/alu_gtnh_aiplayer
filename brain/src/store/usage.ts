// Usage accounting: accumulated by local date.

import path from 'node:path'
import type { Usage } from '../llm/index.ts'
import { fields, finite, withDefault } from '../fields.ts'
import { readJson, writeJsonAtomic } from './files.ts'
import { isRecord, localDateKey } from '../util.ts'

const KEEP_DAYS = 90

const amount = withDefault(finite, 0)
const readDay = fields({ calls: amount, inputTokens: amount, outputTokens: amount, cacheReadTokens: amount, cacheWriteTokens: amount })
export type DayUsage = ReturnType<typeof readDay>

/** Fresh tokens processed (uncached input + cache writes + output), excluding prompt-cache reads. */
export function freshTokens(d: Pick<DayUsage, 'inputTokens' | 'outputTokens' | 'cacheReadTokens'>): number {
  return Math.max(0, d.inputTokens - d.cacheReadTokens) + d.outputTokens
}

export class UsageStore {
  private readonly file: string
  private days = new Map<string, DayUsage>()

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'usage.json')
    const raw = readJson(this.file)
    if (!isRecord(raw) || !isRecord(raw.days)) return
    for (const [key, day] of Object.entries(raw.days)) if (isRecord(day)) this.days.set(key, readDay(day))
  }

  add(usage: Usage, now: number = Date.now()): void {
    const key = localDateKey(now)
    const day = this.days.get(key) ?? readDay({})
    day.calls += 1
    day.inputTokens += usage.inputTokens
    day.outputTokens += usage.outputTokens
    day.cacheReadTokens += usage.cacheReadTokens ?? 0
    day.cacheWriteTokens += usage.cacheWriteTokens ?? 0
    this.days.set(key, day)
    const keys = [...this.days.keys()].sort()
    for (const old of keys.slice(0, -KEEP_DAYS)) this.days.delete(old)
    writeJsonAtomic(this.file, { days: Object.fromEntries([...this.days.entries()].sort()) })
  }

  today(now: number = Date.now()): DayUsage {
    return { ...(this.days.get(localDateKey(now)) ?? readDay({})) }
  }

  /** Fresh tokens used today (input minus cache reads, plus output), compared with the daily limit. */
  todayTokens(now: number = Date.now()): number {
    return freshTokens(this.today(now))
  }
}
