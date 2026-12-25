// "This server": what the owner sets once for the whole game server, whichever world it has loaded. For now the time
// zone of the clock the bots read (time-zone.ts); empty means the zone of the machine the brain runs on.
//
// The file (server-settings.json) is in the folder the squad shares, outside the folders of the worlds, so the leader
// and every member read the same; a bot in no squad keeps it in its own data folder. Every brain reads the file again
// whenever another has written it, so a change on one panel reaches all of them without a restart.

import path from 'node:path'
import { timeZoneNamed } from '../time-zone.ts'
import { fields } from '../fields.ts'
import { SharedJson } from './json-file.ts'

export interface ServerSettings {
  /** An IANA zone name ("America/Chicago"); empty for the host's zone. */
  timezone: string
}

const FILE = 'server-settings.json'

/** A zone the owner asked for that is not one. */
export class UnknownTimeZone extends Error {
  readonly timezone: string
  constructor(timezone: string) {
    super(`unknown time zone: ${timezone}`)
    this.timezone = timezone
  }
}

/** What a file holds, with anything that is not a known zone read as none. */
const clean = fields({ timezone: (raw: unknown): string => (typeof raw === 'string' ? timeZoneNamed(raw) : undefined) ?? '' })

export class ServerSettingsStore {
  private readonly file: SharedJson<ServerSettings>

  /** sharedDir is the squad's folder, or the bot's own data folder when it is in no squad. */
  constructor(sharedDir: string) {
    this.file = new SharedJson(path.join(sharedDir, FILE), clean)
  }

  get(): ServerSettings {
    return this.file.get()
  }

  /** Changes what is given and keeps the rest. An empty zone means the host's; a name that is no zone throws UnknownTimeZone. */
  set(change: { timezone?: string }): ServerSettings {
    const asked = change.timezone?.trim() ?? this.get().timezone
    const timezone = asked === '' ? '' : timeZoneNamed(asked)
    if (timezone === undefined) throw new UnknownTimeZone(asked)
    if (timezone !== this.get().timezone) this.file.set({ timezone } satisfies ServerSettings)
    return this.get()
  }
}
