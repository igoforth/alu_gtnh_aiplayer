// The agent's input events: game events from the bridge, plus those the brain produces itself (panel commands,
// reminders, internal notices).

import type { BridgeEvent, Item, PlayerView, SeenBlock, TaskInfo } from '../bridge/protocol.ts'
import { N_, _, t } from '../i18n/agent.ts'
import { closedScreenText, compactJson, dimName, formatItems, formatPos, nameOf, taskLines, trimTaskResult, withLocalNames } from '../tools/format.ts'
import { waypointText } from '../tools/waypoints.ts'
import { clockText, sameDate, wallTime } from '../time-zone.ts'
import { firstLine } from '../util.ts'

export type AgentEvent =
  /**
   * speaker: where they stood, where they looked and what they pointed at when saying it (provided by the body; older
   * bodies don't).
   */
  | { type: 'chat'; time: number; player: string; message: string; isBot: boolean; speaker?: PlayerView }
  /** isBot: the whisper came from another bot (only newer bodies provide it; treated as no when absent). */
  /** mate: from a bot of this bot's squad, which is heard as a player is; wake: whether this one may wake the talk line. */
  | { type: 'whisper'; time: number; from: string; message: string; isBot?: boolean; speaker?: PlayerView; mate?: true; wake?: boolean }
  | { type: 'bot_message'; time: number; text: string }
  | { type: 'task_started'; time: number; task: TaskInfo }
  | { type: 'task_ended'; time: number; task: TaskInfo }
  /**
   * A batch that was dropped off and left running, or whose task was canceled, is over, and the body set the programmed circuit it had changed
   * back to its original value (restored), or didn't, and why (reason: someone changed it meanwhile, the machine is
   * gone).
   * at is where the circuit is (the machine for a single block, the input bus for a multiblock); set is what the task
   * set, was the original, now the present value.
   */
  | { type: 'machine_circuit'; time: number; task: string; at: { x: number; y: number; z: number }; machine?: { x: number; y: number; z: number }; set: number; was: number; now?: number; restored: boolean; reason?: string }
  | { type: 'hurt'; time: number; source: string; amount: number; health: number }
  /**
   * Creatures came after it and the body is dealing with them by itself (state: fighting them, getting away from
   * them, cornered and fighting), or it is over (clear). threats: what is after it, more: how many further ones.
   * kill / die: the seconds it needs to kill them and they need to kill it, where the body could work them out.
   * seconds: how long this has gone on. killed: what died in it. task: the task that was set aside and starts again.
   */
  | { type: 'threat'; time: number; state: 'fight' | 'evade' | 'cornered' | 'clear'; threats: { kind: string; health?: number; distance?: number }[]; more?: number; kill?: number; die?: number; health: number; seconds?: number; killed?: string[]; task?: string }
  | { type: 'death'; time: number; cause: string; at?: { x: number; y: number; z: number; dim?: number }; respawn?: RespawnInfo }
  /**
   * It picked up stacks that a player had dropped: how someone hands it things. items: what went into its inventory,
   * one entry per kind; moreKinds: how many further kinds the body left out. isBot: another bot dropped them.
   */
  | { type: 'given'; time: number; from: string; isBot?: boolean; items: Item[]; moreKinds?: number }
  /**
   * renamed: the owner changed its name (bot.profile); it came online again under the new name, name, and used to be
   * called was. respawn: where it woke up after a death and whether a bed spawn point applied.
   */
  | { type: 'spawned'; time: number; renamed?: { name: string; was: string }; respawn?: RespawnInfo }
  | { type: 'despawned'; time: number; reason: string }
  /**
   * Someone joined the server. isBot: another bot joined (provided by the body; treated as no when an older body
   * doesn't).
   * wake: this time the talk line is woken, as decided by agent/lines.ts (a real person it wasn't woken for within
   * the last 10 minutes; when the body went offline automatically, this is handed over once it is online).
   * lastLeft, lastSaid: when the brain last saw them leave the server and last speak in chat (only when known: the
   * former from what it has seen since this start, the latter from the chat record).
   */
  | { type: 'player_join'; time: number; player: string; isBot?: boolean; wake?: true; lastLeft?: number; lastSaid?: number }
  | { type: 'player_leave'; time: number; player: string }
  | { type: 'server_stopping'; time: number }
  | { type: 'panel_command'; time: number; text: string }
  | { type: 'reminder'; time: number; note: string; line?: 'talk' | 'work' }
  /** A background watcher fired (predicate matched or auto-disabled after repeated errors). */
  | { type: 'watcher'; time: number; id: string; note: string; line: 'talk' | 'work'; reason: 'triggered' | 'disabled'; summary?: string }
  /**
   * Notices the brain produces itself (reconnects, the last turn being interrupted, and so on). wake decides whether
   * it triggers a turn.
   */
  | { type: 'notice'; time: number; text: string; wake: boolean }
  // ── Exchanges between the two lines (docs/TALK_WORK.md) ──
  /**
   * A job or message the talk line hands to the work line (tell_work_line). text is written by the talk line itself;
   * said is what the people talking to the talk line at that time said, attached verbatim by the program (with
   * position and pointing), not retold. saidBefore: this turn's words were already attached to an earlier message and
   * aren't repeated here. reports: which of the work line's reports wake the talk line from this message on (the talk
   * line's choice for this job, stated to the work line with every message).
   */
  | { type: 'told'; time: number; text: string; said: SaidEvent[]; saidBefore?: boolean; reports?: ReportsHeard }
  /**
   * The work line was halted (by the talk line's stop_work, or by the full stop the owner pressed on the panel). It
   * only tells it what happened and doesn't wake it.
   */
  | { type: 'halted'; time: number; by: 'talk' | 'panel'; reason: string; said: SaidEvent[] }
  /**
   * From the work line to the talk line: a progress report, a question (waiting for an answer), the text it left when
   * it stopped, the text it left at the end of a turn while still going (waiting for its own task or routine), or
   * trouble (reported by the program on its behalf: a model API failure, hitting the step limit…). waiting: for
   * progress, what it is still waiting for (a sentence the program writes). heard: for a report, the talk line asked
   * for every report of this job, so this one wakes it.
   */
  | { type: 'worker'; time: number; kind: WorkerNote; text: string; waiting?: string; heard?: boolean; routine?: string }
  /**
   * The work line has stopped (no task on the body, no routine, no answer it is waiting for) but the to-do list still
   * has open items: the program wakes it once and lists them (agent/lines.ts).
   * open is what was "not done" on the list at the moment of waking (items waiting for someone don't count).
   */
  | { type: 'todo'; time: number; open: { id: number; text: string }[] }
  /**
   * A helper the talk line sent off has finished (agent/helpers.ts). task is the task the talk line wrote, steps how
   * many model calls it made, ms how long it took; text is the last thing it wrote (in full, not cut), and note is a
   * sentence from the program on why it ended here. Wakes the talk line, which decides whether to say it, record it
   * or hand it to the work line.
   */
  | { type: 'helper'; time: number; id: string; task: string; status: HelperEnd; steps: number; ms: number; text: string; note?: string; line?: 'work' }

/**
 * How a helper ended: done, it finished thinking (it stopped calling tools); limit, it hit the step limit (it gets
 * one last chance, without tools, to write its reply); stopped, it was stopped; failed, the model API failed;
 * context, the context got too long; budget, the daily token limit was reached; interrupted, the brain restarted
 * before it had finished.
 */
export type HelperEnd = 'done' | 'limit' | 'stopped' | 'failed' | 'context' | 'budget' | 'interrupted'

/**
 * What people say: chat, whispers, and messages sent from the panel. These are what is attached verbatim for the work
 * line when handing over a job or halting.
 */
export type SaidEvent = Extract<AgentEvent, { type: 'chat' | 'whisper' | 'panel_command' }>
/**
 * result: the work line has stopped (no task of its own on the body, no routine running, nothing waiting to be
 * handled) and these are the words it left; wakes the talk line.
 * progress: it left words at the end of a turn but its business isn't finished (a task or routine it started is still
 * running, and it is woken to carry on when that ends); background only, doesn't wake the talk line.
 */
export type WorkerNote = 'report' | 'question' | 'result' | 'progress' | 'trouble'
/**
 * Which of the work line's report calls wake the talk line: every one, or only questions (a plain report is then
 * background). The talk line chooses with tell_work_line, for the job it hands over.
 */
export type ReportsHeard = 'all' | 'questions'

function s(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

function n(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function sameName(a: unknown, b: string): boolean {
  return typeof a === 'string' && a.toLowerCase() === b.toLowerCase()
}

/** The speaker in an event: accepted only if it is an object with at least a position. */
function speakerOf(v: unknown): PlayerView | undefined {
  if (v === null || typeof v !== 'object') return undefined
  const view = v as PlayerView
  return view.block !== undefined || view.pos !== undefined ? view : undefined
}

/** Where a death event says the bot died; a body from before the event carried it says nothing. */
function diedAt(d: Record<string, unknown>): { x: number; y: number; z: number; dim?: number } | undefined {
  if (!isPos(d.pos)) return undefined
  return { x: d.pos.x, y: d.pos.y, z: d.pos.z, ...(typeof d.dim === 'number' ? { dim: d.dim } : {}) }
}

export type DeathDrops = 'kept' | 'none' | 'grave' | 'grave_failed' | 'dropped'

/** Where a respawn after death placed the bot, whether its bed applied, and what became of its inventory. */
export interface RespawnInfo {
  at: { x: number; y: number; z: number; dim?: number }
  bed: 'used' | 'missing' | 'none'
  bedPos?: { x: number; y: number; z: number }
  drops?: DeathDrops
  grave?: { x: number; y: number; z: number }
}

function respawnOf(v: unknown): RespawnInfo | undefined {
  if (v === null || typeof v !== 'object') return undefined
  const r = v as Record<string, unknown>
  if (!isPos(r.pos)) return undefined
  const bed = r.bed === 'used' || r.bed === 'missing' || r.bed === 'none' ? r.bed : undefined
  if (!bed) return undefined
  const drops = r.drops === 'kept' || r.drops === 'none' || r.drops === 'grave' || r.drops === 'grave_failed' || r.drops === 'dropped' ? r.drops : undefined
  return {
    at: { x: r.pos.x, y: r.pos.y, z: r.pos.z, ...(typeof r.dim === 'number' ? { dim: r.dim } : {}) },
    bed,
    ...(isPos(r.bedPos) ? { bedPos: { x: r.bedPos.x, y: r.bedPos.y, z: r.bedPos.z } } : {}),
    ...(drops ? { drops } : {}),
    ...(isPos(r.grave) ? { grave: { x: r.grave.x, y: r.grave.y, z: r.grave.z } } : {}),
  }
}

function isPos(v: unknown): v is { x: number; y: number; z: number } {
  if (v === null || typeof v !== 'object') return false
  const p = v as Record<string, unknown>
  return typeof p.x === 'number' && typeof p.y === 'number' && typeof p.z === 'number'
}

function isTaskInfo(v: unknown): v is TaskInfo {
  if (v === null || typeof v !== 'object') return false
  const t = v as Record<string, unknown>
  return typeof t.id === 'string' && typeof t.type === 'string' && typeof t.state === 'string'
}

/**
 * Translates a bridge event into an agent event.
 * Returns undefined when it has nothing to do with this bot (another bot's business, the bot's own words, an unknown
 * event).
 */
export function fromBridgeEvent(e: BridgeEvent, botName: string, now: number): AgentEvent | undefined {
  const d = e.data
  const time = typeof e.time === 'number' ? e.time : now
  const mine = sameName(d.bot, botName)
  switch (e.event) {
    case 'chat': {
      const player = s(d.player)
      const message = s(d.message)
      if (player.length === 0 || message.length === 0) return undefined
      if (sameName(player, botName)) return undefined // what it says itself is already in the history
      const speaker = speakerOf(d.speaker)
      return { type: 'chat', time, player, message, isBot: d.isBot === true, ...(speaker ? { speaker } : {}) }
    }
    case 'waypoint': {
      // A waypoint shared with everyone, or a place pointed out with a beacon: heard as a line of public chat
      const player = s(d.player)
      if (player.length === 0 || sameName(player, botName)) return undefined
      const { kind, dim, x, y, z } = d
      if ((kind !== 'share' && kind !== 'mark') || typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number' || typeof dim !== 'number') return undefined
      const dims = Array.isArray(d.dims) ? d.dims.filter((v: unknown): v is number => typeof v === 'number') : []
      const message = waypointText({ kind, name: s(d.name), x, y, z, dim, ...(dims.length > 1 ? { dims } : {}), ...(s(d.note).length > 0 ? { note: s(d.note) } : {}) })
      const speaker = speakerOf(d.speaker)
      return { type: 'chat', time, player, message, isBot: d.isBot === true, ...(speaker ? { speaker } : {}) }
    }
    case 'whisper': {
      const from = s(d.from)
      const message = s(d.message)
      if (!mine || from.length === 0 || message.length === 0) return undefined
      const speaker = speakerOf(d.speaker)
      return { type: 'whisper', time, from, message, ...(d.isBot === true ? { isBot: true } : {}), ...(speaker ? { speaker } : {}) }
    }
    case 'bot.message':
      return mine && s(d.text).length > 0 ? { type: 'bot_message', time, text: s(d.text) } : undefined
    case 'task.update': {
      if (!mine || !isTaskInfo(d.task)) return undefined
      const state = d.task.state
      if (state === 'running') return { type: 'task_started', time, task: d.task }
      if (state === 'done' || state === 'failed' || state === 'canceled') return { type: 'task_ended', time, task: d.task }
      return undefined
    }
    case 'machine.circuit': {
      if (!mine || !isPos(d.machine)) return undefined
      return {
        type: 'machine_circuit',
        time,
        task: s(d.task),
        at: isPos(d.bus) ? d.bus : d.machine,
        ...(isPos(d.bus) ? { machine: d.machine } : {}),
        set: n(d.set),
        was: n(d.was),
        ...(typeof d.now === 'number' ? { now: d.now } : {}),
        restored: d.restored === true,
        ...(typeof d.reason === 'string' ? { reason: d.reason } : {}),
      }
    }
    case 'bot.spawned': {
      // Back online after a rename: the event has the new name, and was is the old name still remembered here (the
      // brain's settings change only after the body has answered)
      if (!mine && sameName(d.was, botName)) return { type: 'spawned', time, renamed: { name: s(d.bot), was: s(d.was) } }
      if (!mine) return undefined
      const respawn = respawnOf(d.respawn)
      return { type: 'spawned', time, ...(respawn ? { respawn } : {}) }
    }
    case 'bot.despawned':
      return mine ? { type: 'despawned', time, reason: s(d.reason, 'unknown') } : undefined
    case 'bot.hurt':
      return mine ? { type: 'hurt', time, source: s(d.source, 'unknown'), amount: n(d.amount), health: n(d.health) } : undefined
    case 'bot.threat': {
      const state = s(d.state)
      if (!mine || (state !== 'fight' && state !== 'evade' && state !== 'cornered' && state !== 'clear')) return undefined
      const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
      const threats = (Array.isArray(d.threats) ? d.threats : [])
        .filter((t: unknown): t is Record<string, unknown> => t !== null && typeof t === 'object')
        .map((t) => ({ kind: s(t.kind, '?'), ...(num(t.health) === undefined ? {} : { health: num(t.health) as number }), ...(num(t.distance) === undefined ? {} : { distance: num(t.distance) as number }) }))
      const w = (d.weighing !== null && typeof d.weighing === 'object' ? d.weighing : {}) as Record<string, unknown>
      const killed = Array.isArray(d.killed) ? d.killed.filter((k: unknown): k is string => typeof k === 'string') : []
      const opt = <K extends string>(key: K, v: number | undefined): Partial<Record<K, number>> => (v === undefined ? {} : ({ [key]: v } as Record<K, number>))
      return {
        type: 'threat', time, state, threats, health: n(d.health),
        ...opt('more', num(d.more)), ...opt('kill', num(w.secondsToKillThem)), ...opt('die', num(w.secondsToBeKilled)), ...opt('seconds', num(d.seconds)),
        ...(killed.length > 0 ? { killed } : {}), ...(s(d.task).length > 0 ? { task: s(d.task) } : {}),
      }
    }
    case 'bot.given': {
      const items = Array.isArray(d.items) ? d.items.filter((i: unknown): i is Item => i !== null && typeof i === 'object' && typeof (i as Item).id === 'string') : []
      if (!mine || s(d.from).length === 0 || items.length === 0) return undefined
      return { type: 'given', time, from: s(d.from), ...(d.isBot === true ? { isBot: true } : {}), items, ...(typeof d.moreKinds === 'number' && d.moreKinds > 0 ? { moreKinds: d.moreKinds } : {}) }
    }
    case 'bot.death':
      return mine ? { type: 'death', time, cause: s(d.cause, 'unknown'), ...(diedAt(d) ? { at: diedAt(d) } : {}) } : undefined
    case 'player.join':
      return s(d.player).length > 0 && !sameName(d.player, botName) ? { type: 'player_join', time, player: s(d.player), ...(d.isBot === true ? { isBot: true } : {}) } : undefined
    case 'player.leave':
      return s(d.player).length > 0 && !sameName(d.player, botName) ? { type: 'player_leave', time, player: s(d.player) } : undefined
    case 'server.stopping':
      return { type: 'server_stopping', time }
    default:
      return undefined
  }
}

/**
 * The text shown to the model when a task ends. Results and error details are usually compact JSON; for tasks like
 * building from a schematic or crafting, the result or the list of missing materials is a set of tables, which
 * taskLines lays out as a few short lines (field names as in the protocol), since otherwise truncation would hide the
 * second half from the model.
 */
export function describeTaskEnd(task: TaskInfo): string {
  const text = taskEndText(task)
  // A screen the body closed when a queued task started: the answer to starting it could not say so
  return task.closedScreen && task.closedScreen.atRequest !== true ? `${text}\n${closedScreenText(task.closedScreen)}` : text
}

function taskEndText(task: TaskInfo): string {
  const head = { id: task.id, type: task.type }
  const lines = taskLines(task)
  // Text already laid out: a single line follows directly, several lines each start on their own indented line
  const block = (ls: string[]) => (ls.length === 1 ? ls[0]! : ls.map((l) => `\n  ${l}`).join(''))
  const hasResult = task.result !== undefined && Object.keys(task.result).length > 0
  const result = !hasResult ? '' : lines.result ? block(lines.result) : compactJson(withLocalNames(trimTaskResult(task.result!)), 700)
  if (task.state === 'done') return result ? _('Task {{id}} ({{type}}) finished. Result: {{result}}', { ...head, result }) : _('Task {{id}} ({{type}}) finished.', head)
  if (task.state === 'canceled') return result ? _('Task {{id}} ({{type}}) was canceled. Done so far: {{result}}', { ...head, result }) : _('Task {{id}} ({{type}}) was canceled.', head)
  const e = task.error
  let text = _('Task {{id}} ({{type}}) failed: {{code}}', { ...head, code: e?.code ?? 'unknown' })
  if (e?.message) text += ` — ${e.message}`
  if (e?.detail && Object.keys(e.detail).length > 0) {
    text += lines.error ? lines.error.map((l) => `\n  ${l}`).join('') : ` detail=${compactJson(withLocalNames(e.detail), 500)}`
  }
  if (result) text += `${lines.error || (lines.result?.length ?? 0) > 1 ? '\n  ' : ' '}${_('Done so far: {{result}}', { result })}`
  return text
}

const SEEN_KIND: Record<string, string> = {
  container: N_('container'),
  drawers: N_('drawers'),
  drawer_controller: N_('drawer controller'),
  deep_storage: N_('deep storage'),
  machine: N_('machine'),
  me_terminal: N_('ME terminal'),
}

function seenText(b: SeenBlock): string {
  const name = nameOf(b, { block: true }) ?? b.id ?? _('a block')
  const kindKey = b.kind ? SEEN_KIND[b.kind] : undefined
  const kind = kindKey ? t(kindKey) : undefined
  const tag = kind && !name.toLowerCase().includes(kind.toLowerCase()) ? _(' [{{kind}}]', { kind }) : ''
  return `${name} (${Math.floor(b.x)},${Math.floor(b.y)},${Math.floor(b.z)})${tag}`
}

/**
 * Where the speaker stood, in which dimension, and which block their crosshair pointed at when they spoke. Held items,
 * worn armor and nearby containers are omitted here and read with inspect_entity when needed.
 */
export function speakerLine(name: string, view: PlayerView): string {
  const at = view.block ?? view.pos
  const where = at ? _('standing at {{pos}}', { pos: `(${Math.floor(at.x)},${Math.floor(at.y)},${Math.floor(at.z)})` }) : ''
  const dim = view.dim !== undefined ? _('in {{dimension}}', { dimension: dimName(view.dim) }) : ''
  const position = [where, dim].filter(Boolean).join(' ')
  if (!view.lookingAt) return _('{{name}} {{position}}', { name, position })
  const pointing = _('pointing at {{block}}', { block: seenText(view.lookingAt) })
  return _('{{name}} {{position}}, {{pointing}}', { name, position, pointing })
}

/** How many kinds of item a "picked up what someone dropped" line names. */
const GIVEN_KINDS_SHOWN = 12

/** A speaker or a player who joined, marked when it is another bot. */
function playerName(player: string, isBot: boolean | undefined): string {
  return isBot ? _('{{player}} (a squad mate)', { player }) : player
}

/** Where the speaker stood and what they pointed at, indented under what they said. */
function speakerSuffix(name: string, view: PlayerView | undefined): string {
  return view ? `\n  ${_('({{view}})', { view: speakerLine(name, view) })}` : ''
}


/** How many of each kind, nearest first: "2× Zombie, Skeleton". */
function countKinds(kinds: readonly string[]): string {
  const counts = new Map<string, number>()
  for (const k of kinds) counts.set(k, (counts.get(k) ?? 0) + 1)
  return [...counts].map(([k, c]) => (c > 1 ? `${c}× ${k}` : k)).join(', ')
}

/** What the body's reflex is doing about creatures that came after the bot, in one sentence. */
function describeThreat(ev: Extract<AgentEvent, { type: 'threat' }>): string {
  const parts: string[] = []
  const them = countKinds(ev.threats.map((t) => t.kind)) + (ev.more ? _(' and {{more}} more', { more: ev.more }) : '')
  if (ev.state === 'clear') {
    parts.push(ev.seconds === undefined ? _('Nothing is after you any more') : _('Nothing is after you any more; it took {{seconds}} s', { seconds: ev.seconds }))
    if (ev.killed) parts.push(_('died in it: {{killed}}', { killed: countKinds(ev.killed) }))
  } else {
    if (ev.state === 'fight') parts.push(_('Creatures came after you and your body is fighting them by itself: {{them}}', { them }))
    else if (ev.state === 'cornered') parts.push(_('Your body found no way to get away and is fighting, cornered: {{them}}', { them }))
    else if (ev.seconds !== undefined && ev.seconds >= THREAT_LASTING_S) parts.push(_('Your body has been getting away from creatures for {{seconds}} s and they are still after you: {{them}}', { seconds: ev.seconds, them }))
    else parts.push(_('Creatures came after you and your body is getting away from them by itself: {{them}}', { them }))
    if (ev.kill !== undefined && ev.die !== undefined) parts.push(_('it kills them in about {{kill}} s, they kill you in about {{die}} s', { kill: ev.kill, die: ev.die }))
  }
  parts.push(_('health {{health}}', { health: ev.health }))
  if (ev.task) parts.push(ev.state === 'clear' ? _('task {{task}} starts again from the beginning', { task: ev.task }) : _('task {{task}} waits and starts again afterwards', { task: ev.task }))
  return parts.join(_('; '))
}

/** Getting away that has gone on this long is told as lasting, and wakes the work line. */
export const THREAT_LASTING_S = 20

/** One sentence describing an event. For the model, and also used in the panel's log. */
export function describeEvent(ev: AgentEvent): string {
  switch (ev.type) {
    case 'chat':
      return `${_('{{who}} says: {{message}}', { who: playerName(ev.player, ev.isBot), message: ev.message })}${speakerSuffix(ev.player, ev.speaker)}`
    case 'whisper':
      if (ev.mate) return _('{{player}}, a squad mate, whispers to you: {{message}}', { player: ev.from, message: ev.message })
      return `${_('{{player}} whispers to you: {{message}}', { player: ev.from, message: ev.message })}${speakerSuffix(ev.from, ev.speaker)}`
    case 'bot_message':
      return _('System message: {{text}}', { text: ev.text })
    case 'task_started':
      return _('Task {{id}} ({{type}}) started', { id: ev.task.id, type: ev.task.type })
    case 'task_ended':
      return describeTaskEnd(ev.task)
    case 'machine_circuit': {
      const at = `(${ev.at.x},${ev.at.y},${ev.at.z})`
      const where = ev.machine ? _('{{bus}} (an input bus; the machine is at {{machine}})', { bus: at, machine: `(${ev.machine.x},${ev.machine.y},${ev.machine.z})` }) : at
      const circuit = { task: ev.task, where, was: circuitWord(ev.was) }
      if (ev.restored) {
        return _('The batch for task {{task}} is over: the programmed circuit at {{where}} has been set back to the original {{was}} (this batch used {{set}})', { ...circuit, set: circuitWord(ev.set) })
      }
      const reason = ev.reason ?? _('no reason given')
      return ev.now !== undefined
        ? _('After the batch for task {{task}}, the programmed circuit at {{where}} was not set back to the original {{was}} (it is {{now}} now): {{reason}}', { ...circuit, now: circuitWord(ev.now), reason })
        : _('After the batch for task {{task}}, the programmed circuit at {{where}} was not set back to the original {{was}}: {{reason}}', { ...circuit, reason })
    }
    case 'hurt':
      return _('You took {{amount}} damage (source: {{source}}); health left: {{health}}', { amount: ev.amount, source: ev.source, health: ev.health })
    case 'threat':
      return describeThreat(ev)
    case 'given': {
      const given = { who: playerName(ev.from, ev.isBot), items: formatItems(ev.items, GIVEN_KINDS_SHOWN) }
      return ev.moreKinds
        ? _('You picked up what {{who}} dropped: {{items}}, and {{more}} more kinds', { ...given, more: ev.moreKinds })
        : _('You picked up what {{who}} dropped: {{items}}', given)
    }
    case 'death':
      return describeDeath(ev)
    case 'spawned':
      if (ev.renamed) return _('You came back online under a new name, {{name}} (you were {{was}}); you are the same player', ev.renamed)
      return ev.respawn ? describeRespawn(ev.respawn) : _('You came online')
    case 'despawned':
      return _('You went offline ({{reason}})', { reason: ev.reason })
    case 'player_join': {
      // Facts it can use to decide whether to say hello: how long since they last left and since they last spoke
      // (written only when known)
      const facts = [
        ev.lastLeft !== undefined ? _('{{ago}} since they last left the server', { ago: agoText(ev.time - ev.lastLeft) }) : '',
        ev.lastSaid !== undefined ? _('they last spoke in chat {{ago}} ago', { ago: agoText(ev.time - ev.lastSaid) }) : '',
      ].filter((f) => f.length > 0)
      const who = playerName(ev.player, ev.isBot)
      return facts.length > 0 ? _('{{who}} joined the server ({{facts}})', { who, facts: facts.join(_('; ')) }) : _('{{who}} joined the server', { who })
    }
    case 'player_leave':
      return _('{{player}} left the server', { player: ev.player })
    case 'server_stopping':
      return _('The server is shutting down')
    case 'panel_command':
      return _('Your owner says to you directly: {{text}}', { text: ev.text })
    case 'reminder':
      return _('A reminder you set for yourself is due: {{note}}', { note: ev.note })
    case 'watcher':
      if (ev.reason === 'disabled') {
        return ev.summary
          ? _('Watcher {{id}} was disabled after repeated errors ({{summary}}): {{note}}', { id: ev.id, summary: ev.summary, note: ev.note })
          : _('Watcher {{id}} was disabled after repeated errors: {{note}}', { id: ev.id, note: ev.note })
      }
      return ev.summary
        ? _('Watcher {{id}} triggered ({{summary}}): {{note}}', { id: ev.id, summary: ev.summary, note: ev.note })
        : _('Watcher {{id}} triggered: {{note}}', { id: ev.id, note: ev.note })
    case 'notice':
      return ev.text
    case 'told': {
      const none =
        ev.saidBefore === true
          ? _('(What people said this turn was attached to the previous message; it is not repeated here.)')
          : _('(Nothing said is attached this time: the talk line was not woken this turn by anyone speaking; this was its own decision.)')
      const reports =
        ev.reports === 'all'
          ? `
  ${_('(The talk line is listening to every report on this job: each report call wakes it at once.)')}`
          : ev.reports === 'questions'
            ? `
  ${_('(The talk line wakes on report {question: true} and on the summary you write when your turn ends idle; mid-turn plain report notes stay in background.)')}`
            : ''
      return `${_('From the talk line (it wrote this sentence): {{text}}', { text: ev.text })}${reports}${saidBlock(ev.said, none)}`
    }
    case 'halted': {
      const by = ev.by === 'panel' ? _('your owner pressed stop') : _('by the talk line')
      return (
        (ev.reason ? _('You were stopped ({{by}}): {{reason}}', { by, reason: ev.reason }) : _('You were stopped ({{by}}).', { by })) +
        `\n  ${_("The body's task queue and routine have been canceled, the step you were thinking through was interrupted, and the events you had not handled yet were set aside. This is only to tell you what happened; nothing needs to be done about it. Wait for new instructions before doing anything more.")}` +
        saidBlock(ev.said, '')
      )
    }
    case 'todo': {
      const items = ev.open.map((i) => `#${i.id} ${i.text.length > TODO_TEXT_SHOWN ? `${i.text.slice(0, TODO_TEXT_SHOWN)}…` : i.text}`).join(_(', '))
      return ev.open.length === 1
        ? _('[System] You have stopped, but 1 item on the todo list is not done and not marked as waiting: {{items}}', { items })
        : _('[System] You have stopped, but {{count}} items on the todo list are not done and not marked as waiting: {{items}}', { count: ev.open.length, items })
    }
    case 'worker':
      if (ev.kind === 'progress') return _('The work line is still working ({{waiting}}); this is what it left on the way: {{text}}', { waiting: ev.waiting ?? _('its work is not finished yet'), text: ev.text })
      if (ev.routine !== undefined && ev.kind === 'report') return _('Routine {{routine}}, which the work line started, reports: {{text}}', { routine: ev.routine, text: ev.text })
      if (ev.routine !== undefined && ev.kind === 'question') return _('Routine {{routine}}, which the work line started, asks (pass the answer to the work line with tell_work_line): {{text}}', { routine: ev.routine, text: ev.text })
      return t(WORKER_NOTE_HEAD[ev.kind], { text: ev.text })
    case 'helper':
      return helperText(ev)
  }
}

/** What a log line has room for: for a message from the other line only what it says, not the words around it. */
export function eventHeadline(ev: AgentEvent, max: number): string {
  if (ev.type === 'told') return firstLine(_('From the talk line: {{text}}', { text: ev.text }), max)
  if (ev.type === 'worker') return firstLine(_('From the work line: {{text}}', { text: ev.text }), max)
  if (ev.type === 'todo') return firstLine(_('Still open: {{items}}', { items: ev.open.map((i) => `#${i.id} ${i.text}`).join(_('; ')) }), max)
  return firstLine(describeEvent(ev), max)
}

/** How a helper ended, as a phrase: keys marked with N_(), shown with t(). */
export const HELPER_END_WORD: Record<HelperEnd, string> = {
  done: N_('finished thinking'),
  limit: N_('reached the step limit'),
  stopped: N_('was stopped'),
  failed: N_('stopped on an error'),
  context: N_("stopped because the context outgrew the model's limit"),
  budget: N_("stopped because today's model usage reached its limit"),
  interrupted: N_('did not finish because the brain restarted and everything it had thought of is lost'),
}

function circuitWord(n: number): string {
  return n === 0 ? _('0 (none)') : String(n)
}

function secondsText(s: number): string {
  return s === 1 ? _('1 second') : _('{{n}} seconds', { n: s })
}

/** How long ago, as a word for the model: seconds, minutes, hours, days. */
export function agoText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  // The unit changes from 90 s up, so minutes, hours and days are always at least 2
  if (s < 90) return secondsText(s)
  if (s < 90 * 60) return _('{{n}} minutes', { n: Math.round(s / 60) })
  if (s < 48 * 3600) return _('{{n}} hours', { n: Math.round(s / 3600) })
  return _('{{n}} days', { n: Math.round(s / 86400) })
}

/** How long something took, as a word for people and the model. */
export function spentText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 90 ? secondsText(s) : _('{{n}} minutes', { n: Math.round(s / 60) })
}

/** A step count. */
export function stepsText(n: number): string {
  return n === 1 ? _('1 step') : _('{{n}} steps', { n })
}

/** How many times it called the model, as "called the model N times" reads in a log line. */
export function modelCallsText(n: number): string {
  return n === 1 ? _('1 model call') : _('{{n}} model calls', { n })
}

/** A sentence and the one after it: English puts a space between them, Chinese does not. An empty next adds nothing. */
export function sentences(first: string, next: string): string {
  return next ? _('{{first}} {{next}}', { first, next }) : first
}

/** Clauses of one sentence, in order: joined with commas (Chinese ，, not the 、 of a list of names). */
export function clauses(parts: readonly string[]): string {
  return parts.length === 0 ? '' : parts.reduce((list, item) => _('{{list}}, {{item}}', { list, item }))
}

function describeDeath(ev: Extract<AgentEvent, { type: 'death' }>): string {
  const r = ev.respawn
  if (!r) {
    return ev.at
      ? _('You died ({{cause}}) at {{at}} in {{dimension}}. What was in your inventory may have dropped there.', { at: formatPos(ev.at), dimension: dimName(ev.at.dim), cause: ev.cause })
      : _('You died ({{cause}}). What was in your inventory may have dropped where you died.', { cause: ev.cause })
  }
  const died = ev.at
    ? _('You died ({{cause}}) at {{at}} in {{dimension}}.', { at: formatPos(ev.at), dimension: dimName(ev.at.dim), cause: ev.cause })
    : _('You died ({{cause}}).', { cause: ev.cause })
  const drops = describeDeathDrops(r, ev.at !== undefined)
  const sameDim = ev.at?.dim !== undefined && r.at.dim !== undefined && ev.at.dim === r.at.dim
  return sentences(sentences(died, drops), describeRespawn(r, sameDim))
}

function describeDeathDrops(r: RespawnInfo, hasDeathPos: boolean): string {
  if (r.drops === 'grave' && r.grave) return _('Your inventory is in a grave at {{at}}.', { at: formatPos(r.grave) })
  if (r.drops === 'kept') return _('Your inventory was kept.')
  if (r.drops === 'none') return ''
  if (r.drops === 'grave_failed') {
    return hasDeathPos
      ? _('No grave could be placed; what was in your inventory dropped there.')
      : _('No grave could be placed; what was in your inventory dropped where you died.')
  }
  if (r.drops === 'dropped') {
    return hasDeathPos ? _('What was in your inventory dropped there.') : _('What was in your inventory dropped where you died.')
  }
  return hasDeathPos ? _('What was in your inventory may have dropped there.') : _('What was in your inventory may have dropped where you died.')
}

/** Where a post-death respawn placed the bot, and whether its bed spawn point applied. */
function describeRespawn(r: RespawnInfo, sameDim = false): string {
  const at = formatPos(r.at)
  if (sameDim || r.at.dim === undefined) {
    if (r.bed === 'used') return _('You respawned with your bed at {{at}}.', { at })
    if (r.bed === 'missing') {
      return r.bedPos
        ? _('You respawned near spawn at {{at}} (your bed at {{bed}} was missing or obstructed).', { at, bed: formatPos(r.bedPos) })
        : _('You respawned near spawn at {{at}} (your bed was missing or obstructed).', { at })
    }
    return _('You respawned near spawn at {{at}}.', { at })
  }
  const where = { at, dimension: dimName(r.at.dim) }
  if (r.bed === 'used') return _('You respawned with your bed at {{at}} in {{dimension}}.', where)
  if (r.bed === 'missing') {
    return r.bedPos
      ? _('You respawned near spawn at {{at}} in {{dimension}} (your bed at {{bed}} was missing or obstructed).', { ...where, bed: formatPos(r.bedPos) })
      : _('You respawned near spawn at {{at}} in {{dimension}} (your bed was missing or obstructed).', where)
  }
  return _('You respawned near spawn at {{at}} in {{dimension}}.', where)
}

/**
 * How a finished helper is shown to the talk line: which one, how it ended, steps and duration, the task it was
 * given, and the full text it wrote last.
 */
function helperText(ev: Extract<AgentEvent, { type: 'helper' }>): string {
  const head = { id: ev.id, ending: t(HELPER_END_WORD[ev.status]), steps: stepsText(ev.steps), spent: spentText(ev.ms) }
  const parts = [
    ev.note
      ? _('Helper {{id}}, which you sent out, {{ending}} ({{steps}}, {{spent}}). {{note}}', { ...head, note: ev.note })
      : _('Helper {{id}}, which you sent out, {{ending}} ({{steps}}, {{spent}}).', head),
  ]
  parts.push(`  ${_('What you gave it (as you wrote it then): {{task}}', { task: ev.task })}`)
  if (ev.status !== 'interrupted') {
    const handed = ev.status === 'done' || ev.status === 'limit'
    if (ev.text.length === 0) parts.push(`  ${_('It left nothing written.')}`)
    else if (handed) parts.push(`  ${_('What it handed back (verbatim; only you can see it):\n{{text}}', { text: ev.text })}`)
    else parts.push(`  ${_('The last thing it wrote (verbatim; only you can see it):\n{{text}}', { text: ev.text })}`)
  }
  return parts.join('\n')
}

/**
 * How many characters of each item are given in the sentence that wakes the work line (the full text is in the list
 * in "current state").
 */
const TODO_TEXT_SHOWN = 80

const WORKER_NOTE_HEAD: Record<Exclude<WorkerNote, 'progress'>, string> = {
  report: N_('The work line reports: {{text}}'),
  question: N_('The work line asks (it is waiting for an answer; pass one to it with tell_work_line): {{text}}'),
  result: N_('The work line has stopped; it left this: {{text}}'),
  trouble: N_('Something went wrong with the work line (the program reports this for it): {{text}}'),
}

/**
 * Words attached verbatim: one line each, with the time; the speaker's position and pointing are indented below in
 * the manner of describeEvent.
 */
function saidBlock(said: readonly SaidEvent[], none: string): string {
  if (said.length === 0) return none ? `\n  ${none}` : ''
  const lines = said.map((e) => `[${clockTime(e.time)}] ${describeEvent(e)}`.split('\n').map((l) => `    ${l}`).join('\n'))
  return `\n  ${_('What was said at the time (attached verbatim by the program, not retold; in brackets, where the speaker stood and what they pointed at):')}\n${lines.join('\n')}`
}

/** The time of day with seconds, on the clock the model reads (time-zone.ts). */
export function clockTime(time: number): string {
  return clockText(time, true)
}

/** One line with the time; the date is added when it isn't today. */
export function eventLine(ev: AgentEvent, now: number): string {
  const d = wallTime(ev.time)
  const date = sameDate(ev.time, now) ? '' : `${_('{{month}}/{{day}}', { month: d.month, day: d.day })} `
  return `[${date}${clockTime(ev.time)}] ${describeEvent(ev)}`
}

/**
 * Whether this is an event of the kind "someone is talking to the bot". The fallback reply looks only at this kind.
 */
export function isHumanInput(ev: AgentEvent): ev is SaidEvent {
  return ev.type === 'chat' || ev.type === 'whisper' || ev.type === 'panel_command'
}
