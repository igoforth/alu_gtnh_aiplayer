// "This world": the name the owner gives the world the bots are in, and the rules the owner writes for it, which both
// lines read every turn. They are the owner's (set on the panel under Settings → Player), not something a bot
// remembered.
//
// Each world has its own (world-settings.json in the squad's folder of that world, store/world.ts), shared by the
// squad's bots: every brain reads the file again whenever another has written it. A new world starts with both
// empty; coming back to a world finds them as they were left.
// What the owner had written before worlds (config.json, bot.environment) goes to the world the squad's other old
// files were adopted into, written there once by the leader or by a bot without a squad.
// With a body that reports no world there is only the config's entry, as before.

import fs from 'node:fs'
import path from 'node:path'
import { isRecord } from '../util.ts'
import { ENVIRONMENT_NAME_MAX_CHARS, ENVIRONMENT_RULES_MAX_CHARS } from './config.ts'
import type { ConfigStore } from './config.ts'
import { readJson, writeJsonAtomic } from './files.ts'

export interface WorldSettings {
  name: string
  rules: string
}

const FILE = 'world-settings.json'

const clean = (raw: unknown): WorldSettings => ({
  name: (isRecord(raw) && typeof raw.name === 'string' ? raw.name : '').trim().slice(0, ENVIRONMENT_NAME_MAX_CHARS),
  rules: (isRecord(raw) && typeof raw.rules === 'string' ? raw.rules : '').trim().slice(0, ENVIRONMENT_RULES_MAX_CHARS),
})

export class WorldSettingsStore {
  private readonly file: string | undefined
  private readonly config: ConfigStore
  private value: WorldSettings = { name: '', rules: '' }
  private stamp = ''

  /**
   * worldDir is the squad's folder of the loaded world; undefined when the body reports no world.
   * adopt: this world is the one the old files went to and this brain may bring the config's entry along.
   */
  constructor(opts: { worldDir: string | undefined; config: ConfigStore; adopt?: boolean }) {
    this.config = opts.config
    this.file = opts.worldDir !== undefined ? path.join(opts.worldDir, FILE) : undefined
    if (this.file !== undefined && opts.adopt && !fs.existsSync(this.file)) {
      const old = clean(opts.config.get().bot.environment)
      if (old.name.length > 0 || old.rules.length > 0) writeJsonAtomic(this.file, old)
    }
  }

  private fileStamp(): string {
    const s = this.file !== undefined ? fs.statSync(this.file, { throwIfNoEntry: false }) : undefined
    return s ? `${s.ino} ${s.mtimeMs} ${s.size}` : ''
  }

  /** The owner's name and rules for the loaded world. */
  get(): WorldSettings {
    if (this.file === undefined) return clean(this.config.get().bot.environment)
    const stamp = this.fileStamp()
    if (stamp !== this.stamp) {
      this.stamp = stamp
      this.value = clean(stamp === '' ? undefined : readJson(this.file))
    }
    return this.value
  }

  /** Changes what is given and keeps the rest. */
  set(change: { name?: unknown; rules?: unknown }): WorldSettings {
    const now = this.get()
    const next = clean({ name: typeof change.name === 'string' ? change.name : now.name, rules: typeof change.rules === 'string' ? change.rules : now.rules })
    if (this.file === undefined) {
      this.config.update((c) => void (c.bot.environment = next))
      return next
    }
    if (next.name !== now.name || next.rules !== now.rules) {
      writeJsonAtomic(this.file, next)
      this.stamp = ''
    }
    return this.get()
  }
}
