// Telemetry, opt-in (docs/TELEMETRY.md): what the brain already records for its owner (the feedback book, the
// programs it wrote) is also sent to a collector, so that what goes wrong across many bots can be found and fixed.
// It sends only while telemetry.json names a collector.

import path from 'node:path'
import { JsonFile } from '../store/json-file.ts'
import { isRecord } from '../util.ts'
import { TelemetrySettingsStore } from './settings.ts'
import { TelemetryShipper } from './shipper.ts'
import { FeedbackSource, RunSource, type Source } from './sources.ts'

/** How far the collector has each source. */
interface Sent {
  feedback: number
  runs: string[]
}

function readSent(raw: unknown): Sent {
  const r = isRecord(raw) ? raw : {}
  return { feedback: typeof r.feedback === 'number' && r.feedback >= 0 ? r.feedback : 0, runs: Array.isArray(r.runs) ? r.runs.filter((f): f is string => typeof f === 'string') : [] }
}

export interface TelemetryOptions {
  dataDir: string
  sharedDir: string
  /**
   * Whether this brain sends the feedback book. A squad writes one book, so one brain sends it: the leader's (a
   * member's brain may be stopped for days).
   */
  sendsFeedback: boolean
  identity: () => { bot: string; brain: string; mod?: string }
  log: (message: string) => void
  fetch?: typeof fetch
  intervalMs?: number
}

export function createTelemetry(o: TelemetryOptions): TelemetryShipper {
  const sent = new JsonFile<Sent>(path.join(o.dataDir, 'telemetry-state.json'), readSent)
  const sources: Source[] = [
    ...(o.sendsFeedback ? [new FeedbackSource(path.join(o.sharedDir, 'feedback.jsonl'), { get: () => sent.get().feedback, set: (feedback) => sent.set({ ...sent.get(), feedback }) })] : []),
    new RunSource(path.join(o.dataDir, 'logs', 'runs'), () => o.identity().bot, { get: () => sent.get().runs, set: (runs) => sent.set({ ...sent.get(), runs }) }),
  ]
  const settings = new TelemetrySettingsStore(o.sharedDir)
  return new TelemetryShipper({
    settings: () => settings.get(),
    sources,
    identity: o.identity,
    log: o.log,
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.intervalMs !== undefined ? { intervalMs: o.intervalMs } : {}),
  })
}
