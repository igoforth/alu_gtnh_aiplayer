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
import { fields, string } from '../fields.ts'
import { trimmedText } from '../util.ts'
import { ENVIRONMENT_NAME_MAX_CHARS, ENVIRONMENT_RULES_MAX_CHARS } from './config.ts'
import type { ConfigStore } from './config.ts'
import { SharedJson } from './json-file.ts'

export interface WorldSettings {
  name: string
  rules: string
}

const FILE = 'world-settings.json'

const clean = fields({
  name: (raw: unknown) => trimmedText(raw, ENVIRONMENT_NAME_MAX_CHARS),
  rules: (raw: unknown) => trimmedText(raw, ENVIRONMENT_RULES_MAX_CHARS),
})

export class WorldSettingsStore {
  /** undefined when the body reports no world. */
  private readonly file: SharedJson<WorldSettings> | undefined
  private readonly config: ConfigStore

  /**
   * worldDir is the squad's folder of the loaded world; undefined when the body reports no world.
   * adopt: this world is the one the old files went to and this brain may bring the config's entry along.
   */
  constructor(opts: { worldDir: string | undefined; config: ConfigStore; adopt?: boolean }) {
    this.config = opts.config
    if (opts.worldDir === undefined) return
    const file = path.join(opts.worldDir, FILE)
    this.file = new SharedJson(file, clean)
    if (opts.adopt && !fs.existsSync(file)) {
      const old = clean(opts.config.get().bot.environment)
      if (old.name || old.rules) this.file.set(old)
    }
  }

  /** The owner's name and rules for the loaded world. */
  get(): WorldSettings {
    return this.file?.get() ?? clean(this.config.get().bot.environment)
  }

  /** Changes what is given and keeps the rest. */
  set(change: { name?: unknown; rules?: unknown }): WorldSettings {
    const now = this.get()
    const next = clean({ name: string(change.name) ?? now.name, rules: string(change.rules) ?? now.rules })
    if (!this.file) this.config.update((c) => void (c.bot.environment = next))
    else if (next.name !== now.name || next.rules !== now.rules) this.file.set(next)
    return this.file?.get() ?? next
  }
}
