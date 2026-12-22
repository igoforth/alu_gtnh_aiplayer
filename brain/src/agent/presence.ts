// Automatic login and logout: with no real person on the server and nothing on its hands, it goes offline by itself
// after a while; it comes back when a real person joins, the owner sends a command from the panel, or a reminder it
// set comes due.
// Off by default (bot.presence.idleOffline in the settings).
//
// This only handles automatic logout: "take offline" clicked by the owner isn't its business (wantOnline is false
// then, and nothing here does anything), and it is never called back up from here after that.
// "It is offline automatically right now" is recorded in the config (bot.awayIdle), so it still holds after the brain
// restarts: connecting to the game doesn't bring it out, it waits for one of the three things above.
// Other bots don't count as real people. While it is offline, the body still tells the brain who joins and leaves
// (the bridge is connected to the server, not to its player).

import { _ } from '../i18n/agent.ts'
import { BridgeError } from '../bridge/protocol.ts'
import type { BridgeEvent, ServerInfo, TaskList } from '../bridge/protocol.ts'
import { spawnParams } from '../store/config.ts'
import type { BotSkin } from '../store/config.ts'
import { errorText } from '../util.ts'

export interface PresenceSettings {
  botName: string
  /** The skin it wears: given to the body together with the login. */
  skin: BotSkin | null
  /** Whether the owner wants it online (bring online / take offline on the panel). */
  wantOnline: boolean
  /** Whether automatic login and logout is on. */
  enabled: boolean
  /** How many minutes without real people and without anything to do before going offline. */
  idleMinutes: number
  /** Whether it is offline automatically right now. */
  away: boolean
}

export interface PresenceDeps {
  settings(): PresenceSettings
  /** Records "offline automatically right now" (saved to disk). */
  setAway(away: boolean): void
  bridge: {
    serverInfo(): Promise<ServerInfo>
    taskList(bot: string): Promise<TaskList>
    botStatus(bot: string): Promise<{ online?: boolean }>
    botSpawn(p: { name: string; skin?: { value: string; signature: string } }): Promise<unknown>
    botDespawn(bot: string): Promise<unknown>
  }
  /** Whether it is connected to the game. */
  connected(): boolean
  /** Whether it is online (undefined when unknown). */
  online(): boolean | undefined
  /**
   * Whether the brain has anything going on: a line running a turn or with queued events, a tracked task, a running
   * routine, open items on the to-do list (Lines.busy). Both the regular check and the recheck before going offline
   * look at it.
   */
  busy(): boolean
  log(entry: { kind: 'info' | 'error'; text: string }): void
  now?(): number
}

/** The body explicitly refused (as opposed to a disconnect or timeout, where it is unknown whether it did it). */
const refused = (e: unknown): boolean => e instanceof BridgeError && e.code !== 'disconnected' && e.code !== 'timeout'

export class Presence {
  private readonly deps: PresenceDeps
  /** Real people on the server (lower-case names); undefined before the first check. */
  private humans: Set<string> | undefined
  /** Since when there have been "no real people and nothing to do". */
  private idleSince: number | undefined
  /** Logins and logouts are done one at a time and never overlap. */
  private chain: Promise<void> = Promise.resolve()

  constructor(deps: PresenceDeps) {
    this.deps = deps
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  private serial(fn: () => Promise<void>): Promise<void> {
    const next = this.chain.then(fn, fn)
    this.chain = next.catch(() => undefined)
    return next
  }

  private humansIn(info: ServerInfo): Set<string> {
    const me = this.deps.settings().botName.toLowerCase()
    return new Set((info.players ?? []).filter((p) => p.isBot !== true && p.name.toLowerCase() !== me).map((p) => p.name.toLowerCase()))
  }

  /**
   * After connecting to the game: check who is on the server. If it is offline automatically and there is a real
   * person on the server, bring it up.
   */
  onReady(): Promise<void> {
    return this.serial(async () => {
      this.idleSince = undefined
      try {
        this.humans = this.humansIn(await this.deps.bridge.serverInfo())
      } catch {
        this.humans = undefined
        return
      }
      if (this.deps.settings().away && this.humans.size > 0) await this.back(_('Real players are on the server ({{players}})', { players: [...this.humans].join(_(', ')) }))
    })
  }

  onDisconnected(): void {
    this.humans = undefined
    this.idleSince = undefined
  }

  /** Events pushed by the body: only real people joining and leaving matter here. */
  onEvent(e: BridgeEvent): void {
    if (e.event !== 'player.join' && e.event !== 'player.leave') return
    const name = typeof e.data.player === 'string' ? e.data.player : ''
    if (name.length === 0 || e.data.isBot === true || name.toLowerCase() === this.deps.settings().botName.toLowerCase()) return
    if (e.event === 'player.leave') {
      this.humans?.delete(name.toLowerCase())
      return
    }
    this.humans?.add(name.toLowerCase())
    if (this.deps.settings().away) void this.comeBack(_('{{name}} joined the server', { name }))
  }

  /** Called every so often: is it time to go offline. */
  tick(): Promise<void> {
    return this.serial(async () => {
      const s = this.deps.settings()
      if (!this.deps.connected()) {
        this.idleSince = undefined
        return
      }
      if (s.away) {
        // It is recorded as "offline automatically" but is online (that logout got no answer and didn't actually
        // happen, or someone else called it up): ask the body, and drop the record if it really is online
        if (this.deps.online() === true) {
          const status = await this.deps.bridge.botStatus(s.botName).catch(() => undefined)
          if (status?.online === true) this.deps.setAway(false)
          return
        }
        // The switch was turned off: it is no longer "offline automatically", so bring it online as the owner
        // originally wanted
        if (!s.enabled) await this.back(_('Automatic presence was turned off'))
        return
      }
      if (!s.enabled || !s.wantOnline || this.deps.online() !== true || this.humans === undefined || this.humans.size > 0 || this.deps.busy()) {
        this.idleSince = undefined
        return
      }
      this.idleSince ??= this.now()
      if (this.now() - this.idleSince < s.idleMinutes * 60_000) return
      await this.leave(s)
    })
  }

  /**
   * If it is offline automatically, bring it up (reason goes into the log: why it came up). Does nothing otherwise.
   * Called first when the owner sends a command from the panel or a reminder it set comes due; the matter is handed
   * to it once it is back.
   */
  comeBack(reason: string): Promise<void> {
    return this.serial(() => this.back(reason))
  }

  private async back(reason: string): Promise<void> {
    const s = this.deps.settings()
    if (!s.away) return
    // "Offline automatically" is only remembered while the owner wants it online (clicking take offline on the panel
    // clears it), so getting here means the owner wants it online
    this.deps.setAway(false)
    this.idleSince = undefined
    try {
      const status = await this.deps.bridge.botStatus(s.botName).catch(() => undefined)
      if (status?.online !== true) await this.deps.bridge.botSpawn(spawnParams({ name: s.botName, skin: s.skin }))
      this.deps.log({ kind: 'info', text: _('{{bot}} came online by itself: {{reason}}.', { bot: s.botName, reason }) })
    } catch (e) {
      // It didn't come up (most likely the game is disconnected): it still counts as offline automatically, and is
      // tried again the next time something happens
      this.deps.setAway(true)
      this.deps.log({ kind: 'error', text: _('Tried to bring {{bot}} online by itself ({{reason}}), but it failed: {{error}}', { bot: s.botName, reason, error: errorText(e) }) })
    }
  }

  private async leave(s: PresenceSettings): Promise<void> {
    // Ask the body once more before going offline: in case a join or leave event was missed, go by what it says now;
    // the brain also doesn't necessarily track every task queued on the body
    let tasks: TaskList
    try {
      this.humans = this.humansIn(await this.deps.bridge.serverInfo())
      tasks = await this.deps.bridge.taskList(s.botName)
    } catch {
      this.idleSince = undefined
      return
    }
    if (this.humans.size > 0 || tasks.active || (tasks.queue ?? []).length > 0 || this.deps.busy()) {
      this.idleSince = undefined
      return
    }
    // Record it before going offline, so that the "it went offline" event the body sends right after isn't taken as
    // "someone took it offline"
    this.deps.setAway(true)
    this.idleSince = undefined
    try {
      await this.deps.bridge.botDespawn(s.botName)
      this.deps.log({ kind: 'info', text: _('{{bot}} went offline by itself: no real players on the server and nothing on its hands for {{minutes}} minutes. It comes back by itself when a real player joins, the owner sends an instruction from the panel, or one of its reminders is due.', { bot: s.botName, minutes: +s.idleMinutes.toFixed(2) }) })
    } catch (e) {
      // The body refused: it didn't go offline. Disconnect or timeout: unknown whether it did. Assume it did (leave
      // the record alone); if it is in fact still online, the next check puts that right
      if (refused(e)) this.deps.setAway(false)
      this.deps.log({ kind: 'error', text: _('Tried to take {{bot}} offline by itself, but it failed: {{error}}', { bot: s.botName, error: errorText(e) }) })
    }
  }
}
