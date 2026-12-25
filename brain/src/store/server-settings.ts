// "This server": what the owner sets once for the whole game server, whichever world it has loaded. For now the time
// zone of the clock the bots read (time-zone.ts); empty means the zone of the machine the brain runs on.
//
// The file (server-settings.json) is in the folder the squad shares, outside the folders of the worlds, so the leader
// and every member read the same; a bot in no squad keeps it in its own data folder. Every brain reads the file again
// whenever another has written it, so a change on one panel reaches all of them without a restart.

import fs from 'node:fs'
import path from 'node:path'
import { timeZoneNamed } from '../time-zone.ts'
import { isRecord } from '../util.ts'
import { readJson, writeJsonAtomic } from './files.ts'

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
const clean = (raw: unknown): ServerSettings => ({
  timezone: (isRecord(raw) && typeof raw.timezone === 'string' ? timeZoneNamed(raw.timezone) : undefined) ?? '',
})

export class ServerSettingsStore {
  private readonly file: string
  private value: ServerSettings = { timezone: '' }
  private stamp = ''

  /** sharedDir is the squad's folder, or the bot's own data folder when it is in no squad. */
  constructor(sharedDir: string) {
    this.file = path.join(sharedDir, FILE)
  }

  private fileStamp(): string {
    const s = fs.statSync(this.file, { throwIfNoEntry: false })
    return s ? `${s.ino} ${s.mtimeMs} ${s.size}` : ''
  }

  get(): ServerSettings {
    const stamp = this.fileStamp()
    if (stamp !== this.stamp) {
      this.stamp = stamp
      this.value = clean(stamp === '' ? undefined : readJson(this.file))
    }
    return this.value
  }

  /** Changes what is given and keeps the rest. An empty zone means the host's; a name that is no zone throws UnknownTimeZone. */
  set(change: { timezone?: string }): ServerSettings {
    const now = this.get()
    let timezone = now.timezone
    if (change.timezone !== undefined) {
      const asked = change.timezone.trim()
      const zone = asked === '' ? '' : timeZoneNamed(asked)
      if (zone === undefined) throw new UnknownTimeZone(asked)
      timezone = zone
    }
    if (timezone !== now.timezone) {
      writeJsonAtomic(this.file, { timezone } satisfies ServerSettings)
      this.stamp = ''
    }
    return this.get()
  }
}
