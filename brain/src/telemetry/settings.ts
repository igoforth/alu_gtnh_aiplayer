// Where telemetry goes, and as whom: telemetry.json in the folder the squad shares (a bot in no squad keeps it in its
// own data folder). There is no file until the owner opts in, and without one nothing is sent. The collector issues
// the install id and its token together (docs/TELEMETRY.md).

import path from 'node:path'
import { SharedJson } from '../store/json-file.ts'
import { isRecord } from '../util.ts'

export const TELEMETRY_FILE = 'telemetry.json'

export interface TelemetrySettings {
  /** The collector's base URL, without a trailing slash. */
  endpoint: string
  token: string
}

function clean(raw: unknown): TelemetrySettings | undefined {
  if (!isRecord(raw) || typeof raw.endpoint !== 'string' || typeof raw.token !== 'string') return undefined
  const endpoint = raw.endpoint.trim().replace(/\/+$/, '')
  if (!/^https?:\/\//.test(endpoint) || raw.token.length === 0) return undefined
  return { endpoint, token: raw.token }
}

export class TelemetrySettingsStore {
  private readonly file: SharedJson<TelemetrySettings | undefined>

  constructor(sharedDir: string) {
    this.file = new SharedJson(path.join(sharedDir, TELEMETRY_FILE), clean)
  }

  /** Read again whenever the file changed; undefined while the owner has not opted in. */
  get(): TelemetrySettings | undefined {
    return this.file.get()
  }
}
