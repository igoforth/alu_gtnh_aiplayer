// Sends what the sources have to the collector, a batch at a time, and tells a source its batch arrived only when
// the collector said so. Nothing here may get in the way of the bot: a collector that is down or refuses just means
// trying again later, less and less often.

import { gzipSync } from 'node:zlib'
import { errorText } from '../util.ts'
import { RECORD_SCHEMA, type TelemetryRecord } from './record.ts'
import type { TelemetrySettings } from './settings.ts'
import type { Source } from './sources.ts'

export const TELEMETRY_INTERVAL_MS = 60_000
const RETRY_MAX_MS = 60 * 60 * 1000
const BATCH_RECORDS = 100
/** One round sends at most this many batches per source, so catching up on a long history is spread out. */
const BATCHES_PER_ROUND = 5
const SEND_TIMEOUT_MS = 30_000

export interface ShipperDeps {
  /** undefined while the owner has not opted in. */
  settings: () => TelemetrySettings | undefined
  sources: readonly Source[]
  identity: () => { bot: string; brain: string; mod?: string }
  log: (message: string) => void
  fetch?: typeof fetch
  intervalMs?: number
}

export class TelemetryShipper {
  private readonly deps: ShipperDeps
  private timer: NodeJS.Timeout | undefined
  private running = false
  private failures = 0
  private batch = BATCH_RECORDS

  constructor(deps: ShipperDeps) {
    this.deps = deps
  }

  /** The first round comes after a part of an interval, different for every brain, so a squad doesn't send at once. */
  start(): void {
    const interval = this.deps.intervalMs ?? TELEMETRY_INTERVAL_MS
    this.schedule(Math.floor(interval * (0.25 + Math.random() * 0.75)))
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  private schedule(ms: number): void {
    this.timer = setTimeout(() => void this.round().then((ok) => this.next(ok)), ms)
    this.timer.unref()
  }

  private next(ok: boolean): void {
    if (this.timer === undefined) return
    const interval = this.deps.intervalMs ?? TELEMETRY_INTERVAL_MS
    if (ok) {
      if (this.failures > 0) this.deps.log('the collector is taking records again')
      this.failures = 0
    } else this.failures++
    this.schedule(Math.min(RETRY_MAX_MS, interval * 2 ** Math.min(this.failures, 10)))
  }

  /** One round over every source. False when the collector could not be reached or refused, so the next round waits longer. */
  async round(): Promise<boolean> {
    const settings = this.deps.settings()
    if (!settings || this.running) return true
    this.running = true
    try {
      for (const source of this.deps.sources) {
        for (let i = 0; i < BATCHES_PER_ROUND; i++) {
          const pulled = await source.pull(this.batch)
          if (!pulled) break
          if (pulled.records.length > 0) {
            const sent = await this.send(settings, source.name, pulled.records.map((r) => this.envelope(r)))
            if (sent === 'smaller') {
              i--
              continue
            }
            if (!sent) return false
          }
          pulled.commit()
        }
      }
      return true
    } catch (e) {
      this.complain(`could not read what to send: ${errorText(e)}`)
      return false
    } finally {
      this.running = false
    }
  }

  private envelope(r: { id: string; kind: string; time: number; body: Record<string, unknown> }): TelemetryRecord {
    const who = this.deps.identity()
    return { schema: RECORD_SCHEMA, id: r.id, kind: r.kind, time: r.time, bot: who.bot, version: { brain: who.brain, ...(who.mod !== undefined ? { mod: who.mod } : {}) }, body: r.body }
  }

  /**
   * True once the collector has the batch (or it was one record the collector will never take, which is dropped so
   * it doesn't hold up everything after it); 'smaller' when the batch was too big and should be pulled again smaller.
   */
  private async send(settings: TelemetrySettings, source: string, records: TelemetryRecord[]): Promise<boolean | 'smaller'> {
    const body = gzipSync(records.map((r) => JSON.stringify(r)).join('\n'))
    let res: Response
    try {
      res = await (this.deps.fetch ?? fetch)(`${settings.endpoint}/v1/records`, {
        method: 'POST',
        headers: { authorization: `Bearer ${settings.token}`, 'content-type': 'application/x-ndjson', 'content-encoding': 'gzip' },
        body,
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      })
    } catch (e) {
      this.complain(`could not reach the collector: ${errorText(e)}`)
      return false
    }
    if (res.ok) {
      const answer = (await res.json().catch(() => undefined)) as { rejected?: { id: string; reason: string }[] } | undefined
      for (const r of answer?.rejected ?? []) this.deps.log(`the collector did not take ${source} record ${r.id}: ${r.reason}`)
      this.batch = BATCH_RECORDS
      return true
    }
    if (res.status === 413 || res.status === 400) {
      if (records.length > 1) {
        this.batch = Math.max(1, Math.floor(records.length / 2))
        return 'smaller'
      }
      this.deps.log(`the collector refused ${source} record ${records[0]!.id} (${res.status}); it is left out`)
      this.batch = BATCH_RECORDS
      return true
    }
    this.complain(`the collector answered ${res.status}`)
    return false
  }

  /** Says it at the first failure of a run of them, not at every retry. */
  private complain(message: string): void {
    if (this.failures === 0) this.deps.log(`${message}; trying again later`)
  }
}
