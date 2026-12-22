// Local quest book: quests.jsonl + questlines.json (format in the "Quest book" section of docs/PACKDATA.md).
// There is only static content and pure computation here: getting a quest by id, finding quests by
// words/chapter/state, and working out from "the ids of completed quests" whether each quest is done, available or
// still locked.
// Who completed what has to be asked of the server (quest.progress), which isn't this layer's business.

import { isRecord } from '../util.ts'

/**
 * An item a quest asks for or rewards. Without meta any variant works; ore means any item registered under that ore
 * dictionary name can be used instead.
 */
export interface PackItem {
  id?: string
  meta?: number
  count: number
  ore?: string
  /** NBT the item comes with (a bee's species, the enchantments of an enchanted book, …). */
  nbt?: unknown
}

export interface PackQuestTask {
  /** retrieval, optional_retrieval, crafting, checkbox, hunt, location, fluid, meeting, … */
  type: string
  items?: PackItem[]
  /** Any one of items is enough. */
  anyOne?: boolean
  /** NBT is ignored when comparing items. */
  ignoreNBT?: boolean
  /** Whether the items are taken away when the quest is turned in. */
  consume?: boolean
  fluids?: { fluid: string; mb: number }[]
  /** crafting: which ways of making it count, craft / smelt / anvil. */
  allow?: string[]
  /** hunt (kill this many), meeting (go near this many): the creature's registry name and the number. */
  target?: string
  count?: number
  range?: number
  /** x y z are present only with range (how close to that point); without it, reaching the dimension is enough. */
  location?: { name?: string; dim?: number; x?: number; y?: number; z?: number; range?: number; biome?: number; structure?: string; invert?: boolean }
}

export interface PackQuestReward {
  /** item (all are given), choice (pick one), questcompletion (marks another quest as completed too), xp, … */
  type: string
  items?: PackItem[]
  quest?: string
  amount?: number
  levels?: boolean
}

export interface PackQuest {
  /**
   * The same kind of id the server uses (quest.progress, quest.get): a short hexadecimal number for old quests, a
   * full lower-case UUID for new ones.
   */
  id: string
  /** Display name in the pack's language; the English original where the modpack hasn't translated it. */
  name: string
  /** The original English name; absent when it is the same as name. */
  en?: string
  desc: string
  descEn?: string
  /**
   * ids of the chapters it is in, in the order of the book's chapters; empty when it is in no chapter (players can't
   * see it in the book).
   * For quests in QuestBook this field is always refilled from questlines.json, so it can't disagree with the chapter
   * table.
   */
  lines: string[]
  main: boolean
  /** Present only when it isn't NORMAL: CHAIN, UNLOCKED, SECRET, HIDDEN. */
  visibility?: string
  /** ids of the prerequisite quests. */
  pre: string[]
  /** How the prerequisites relate: AND (all), OR (any), XOR (exactly one), … */
  logic: string
  /** How the tasks relate: AND or OR. */
  taskLogic: string
  /** Can be repeated: how many ticks after completion it can be done again. */
  repeat?: number
  autoClaim?: boolean
  tasks: PackQuestTask[]
  rewards: PackQuestReward[]
}

export interface PackQuestLine {
  id: string
  name: string
  en?: string
  desc: string
  descEn?: string
  /** The quests of this chapter, in order of progression. */
  quests: string[]
}

/** complete: done; available: prerequisites met and not done yet (can be done now); locked: prerequisites not met. */
export type QuestState = 'complete' | 'available' | 'locked'

const LEGACY_PREFIX = '00000000-0000-0000-0000-'

/**
 * Brings a quest id given by the model or the server into the form used in the data: lower case; for old quests (a
 * short hexadecimal number, or one dressed up as a UUID) leading zeros are removed.
 * The same rules as the mod's Quests.shortId.
 */
export function normalizeQuestId(raw: string): string {
  let id = raw.trim().toLowerCase()
  if (id.startsWith(LEGACY_PREFIX) && id.length === 36) id = id.slice(LEGACY_PREFIX.length)
  if (/^[0-9a-f]{1,12}$/.test(id)) return id.replace(/^0+(?=.)/, '')
  return id
}

/** Whether it looks like a quest id (a short hexadecimal number or a UUID). */
export function isQuestId(id: string): boolean {
  return /^[0-9a-f]{1,12}$/.test(id) || /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
}

/**
 * BetterQuesting's EnumLogic.getResult: done is how many are satisfied, total how many there are.
 * (Checked against the bytecode of BetterQuesting 3.8.92-GTNH; XNOR there really means "all but one".)
 */
export function logicHolds(logic: string, done: number, total: number): boolean {
  switch (logic) {
    case 'OR':
      return done > 0
    case 'XOR':
      return done === 1
    case 'NAND':
      return done < total
    case 'NOR':
      return done === 0
    case 'XNOR':
      return done === total - 1
    default:
      return done >= total
  }
}

export interface QuestFilter {
  /**
   * Words separated by spaces, each of which has to appear in the name or description (in the pack's language or in
   * English).
   */
  query?: string
  /** Part of a chapter's name (in the pack's language or in English). */
  line?: string
  /** unclaimed: completed with rewards not claimed yet (a part of complete). */
  state?: QuestState | 'unclaimed'
  /**
   * ids of the quests this player has completed; given to filter by state or to have the state included in the
   * results.
   */
  done?: ReadonlySet<string>
  /** Those among them with rewards not claimed yet. */
  unclaimed?: ReadonlySet<string>
}

export interface QuestMatch {
  quest: PackQuest
  /** The chapter shown in the result: the matching one when filtering by chapter, otherwise the first one it is in. */
  line: PackQuestLine
  state?: QuestState
  /** Completed, reward not claimed yet. */
  unclaimed?: boolean
}

export interface QuestSearchResult {
  /**
   * All results, already sorted: in the order of the book without words, and with name matches first when words were
   * given.
   */
  matches: QuestMatch[]
  /** When line was given: the chapters whose name matches (none means the chapter name was wrong). */
  lines?: PackQuestLine[]
  /** How many quests also match but are in no chapter (internal quests that can't be seen in the book; not listed). */
  outsideBook: number
}

interface Indexed {
  quest: PackQuest
  /** Position in the book; -1 when it is in no chapter. */
  order: number
  title: string
  text: string
}

export class QuestBook {
  /** Chapters in the order of the book. */
  readonly lines: readonly PackQuestLine[]
  private readonly byId = new Map<string, Indexed>()
  private readonly lineById = new Map<string, PackQuestLine>()
  /** The quests in the book, in its order (chapter by chapter, each quest counted where it first appears). */
  private readonly inBook: Indexed[] = []
  private readonly outside: Indexed[] = []

  constructor(quests: readonly PackQuest[], lines: readonly PackQuestLine[]) {
    for (const given of quests) {
      if (this.byId.has(given.id)) continue
      // Which chapter a quest is in goes by the chapter table (filled in below), not by the quest's own list
      const quest: PackQuest = { ...given, lines: [] }
      this.byId.set(quest.id, {
        quest,
        order: -1,
        title: `${quest.name}\n${quest.en ?? ''}`.toLowerCase(),
        text: `${quest.desc}\n${quest.descEn ?? ''}`.toLowerCase(),
      })
    }
    // Quests listed in a chapter but missing from the quest table don't count
    this.lines = lines.map((line) => ({ ...line, quests: [...new Set(line.quests)].filter((id) => this.byId.has(id)) }))
    for (const line of this.lines) {
      this.lineById.set(line.id, line)
      for (const id of line.quests) {
        const entry = this.byId.get(id)!
        if (!entry.quest.lines.includes(line.id)) entry.quest.lines.push(line.id)
        if (entry.order >= 0) continue
        entry.order = this.inBook.length
        this.inBook.push(entry)
      }
    }
    for (const entry of this.byId.values()) if (entry.order < 0) this.outside.push(entry)
  }

  /** Total number of quests (including those in no chapter). */
  get size(): number {
    return this.byId.size
  }

  /** Every quest in book order, followed by quests outside any chapter. */
  all(): PackQuest[] {
    return [...this.inBook, ...this.outside].map((e) => e.quest)
  }

  get(id: string): PackQuest | undefined {
    return this.byId.get(normalizeQuestId(id))?.quest
  }

  /** The chapters a quest is in, in the order of the book. */
  linesOf(quest: PackQuest): PackQuestLine[] {
    return quest.lines.map((id) => this.lineById.get(id)).filter((l): l is PackQuestLine => l !== undefined)
  }

  questsOf(line: PackQuestLine): PackQuest[] {
    return line.quests.map((id) => this.byId.get(id)!.quest)
  }

  /**
   * The same way BetterQuesting works out "unlocked": without prerequisites it is unlocked; otherwise count how many
   * prerequisites are completed and let their logic decide.
   * A prerequisite pointing to a quest that doesn't exist counts toward the total but is never completed.
   */
  state(quest: PackQuest, done: ReadonlySet<string>): QuestState {
    if (done.has(quest.id)) return 'complete'
    if (quest.pre.length === 0) return 'available'
    const met = quest.pre.filter((id) => this.byId.has(id) && done.has(id)).length
    return logicHolds(quest.logic, met, quest.pre.length) ? 'available' : 'locked'
  }

  /** Progress of a chapter: completed, and available now. */
  progressOf(line: PackQuestLine, done: ReadonlySet<string>): { complete: number; available: number } {
    let complete = 0
    let available = 0
    for (const quest of this.questsOf(line)) {
      const state = this.state(quest, done)
      if (state === 'complete') complete++
      else if (state === 'available') available++
    }
    return { complete, available }
  }

  find(filter: QuestFilter): QuestSearchResult {
    const words = (filter.query ?? '').toLowerCase().split(/\s+/).filter((w) => w.length > 0)
    const wantLine = filter.line?.trim().toLowerCase()
    const lines = wantLine === undefined || wantLine.length === 0 ? undefined : this.lines.filter((l) => `${l.name}\n${l.en ?? ''}`.toLowerCase().includes(wantLine))
    const lineIds = lines ? new Set(lines.map((l) => l.id)) : undefined

    /**
     * If this quest matches, gives the number of words that didn't match in its name (only in the description);
     * undefined when it doesn't match.
     */
    const fits = (entry: Indexed): { misses: number; state: QuestState | undefined; unclaimed: boolean } | undefined => {
      const state = filter.done ? this.state(entry.quest, filter.done) : undefined
      const unclaimed = state === 'complete' && filter.unclaimed?.has(entry.quest.id) === true
      if (filter.state === 'unclaimed' ? !unclaimed : filter.state !== undefined && state !== filter.state) return undefined
      let misses = 0
      for (const word of words) {
        if (entry.title.includes(word)) continue
        if (!entry.text.includes(word)) return undefined
        misses++
      }
      return { misses, state, unclaimed }
    }

    const found: { match: QuestMatch; misses: number; entry: Indexed }[] = []
    for (const entry of this.inBook) {
      const lineId = lineIds ? entry.quest.lines.find((id) => lineIds.has(id)) : entry.quest.lines[0]
      if (lineId === undefined) continue
      const fit = fits(entry)
      if (!fit) continue
      const match: QuestMatch = { quest: entry.quest, line: this.lineById.get(lineId)! }
      if (fit.state !== undefined) match.state = fit.state
      if (fit.unclaimed) match.unclaimed = true
      found.push({ match, misses: fit.misses, entry })
    }
    if (words.length > 0) {
      // More words matched in the name come first; when all are in the name, shorter names (more likely the one being
      // looked for) come first; the rest in the order of the book
      const length = (f: { misses: number; match: QuestMatch }): number => (f.misses === 0 ? f.match.quest.name.length : 0)
      found.sort((a, b) => a.misses - b.misses || length(a) - length(b) || a.entry.order - b.entry.order)
    }
    // When filtering by chapter, quests in no chapter can't match anyway
    const outsideBook = lineIds ? 0 : this.outside.filter((entry) => fits(entry) !== undefined).length
    const result: QuestSearchResult = { matches: found.map((f) => f.match), outsideBook }
    if (lines) result.lines = lines
    return result
  }
}

// ── Reading the files ──

function text(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function optionalText(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

function ids(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : []
}

function records(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.filter(isRecord) : []
}

function parseItems(v: unknown): PackItem[] {
  return records(v).map((raw) => {
    const item: PackItem = { count: typeof raw.count === 'number' && raw.count > 0 ? raw.count : 1 }
    if (typeof raw.id === 'string' && raw.id.length > 0) item.id = raw.id
    if (typeof raw.meta === 'number') item.meta = raw.meta
    const ore = optionalText(raw.ore)
    if (ore !== undefined) item.ore = ore
    if (raw.nbt !== undefined && raw.nbt !== null) item.nbt = raw.nbt
    return item
  })
}

function parseTask(raw: Record<string, unknown>): PackQuestTask {
  const task: PackQuestTask = { type: optionalText(raw.type) ?? 'unknown' }
  const items = parseItems(raw.items)
  if (items.length > 0) task.items = items
  if (raw.anyOne === true) task.anyOne = true
  if (raw.ignoreNBT === true) task.ignoreNBT = true
  if (typeof raw.consume === 'boolean') task.consume = raw.consume
  const fluids = records(raw.fluids).flatMap((f) => (typeof f.fluid === 'string' && typeof f.mb === 'number' ? [{ fluid: f.fluid, mb: f.mb }] : []))
  if (fluids.length > 0) task.fluids = fluids
  if (Array.isArray(raw.allow)) task.allow = ids(raw.allow)
  const target = optionalText(raw.target)
  if (target !== undefined) task.target = target
  if (typeof raw.count === 'number') task.count = raw.count
  if (typeof raw.range === 'number') task.range = raw.range
  if (isRecord(raw.location)) {
    const l = raw.location
    const location: NonNullable<PackQuestTask['location']> = {}
    const name = optionalText(l.name)
    if (name !== undefined) location.name = name
    for (const key of ['dim', 'x', 'y', 'z', 'range', 'biome'] as const) {
      const n = l[key]
      if (typeof n === 'number') location[key] = n
    }
    const structure = optionalText(l.structure)
    if (structure !== undefined) location.structure = structure
    if (l.invert === true) location.invert = true
    task.location = location
  }
  return task
}

function parseReward(raw: Record<string, unknown>): PackQuestReward {
  const reward: PackQuestReward = { type: optionalText(raw.type) ?? 'unknown' }
  const items = parseItems(raw.items)
  if (items.length > 0) reward.items = items
  const quest = optionalText(raw.quest)
  if (quest !== undefined) reward.quest = quest
  if (typeof raw.amount === 'number') {
    reward.amount = raw.amount
    reward.levels = raw.levels === true
  }
  return reward
}

/**
 * One line of quests.jsonl. Returns undefined when it can't be recognized (no id or name); fields of the wrong type
 * are treated as absent.
 */
export function parseQuest(raw: unknown): PackQuest | undefined {
  if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id.length === 0 || typeof raw.name !== 'string') return undefined
  const quest: PackQuest = {
    id: raw.id,
    name: raw.name,
    desc: text(raw.desc),
    lines: ids(raw.lines),
    main: raw.main === true,
    pre: ids(raw.pre),
    logic: optionalText(raw.logic) ?? 'AND',
    taskLogic: optionalText(raw.taskLogic) ?? 'AND',
    tasks: records(raw.tasks).map(parseTask),
    rewards: records(raw.rewards).map(parseReward),
  }
  const en = optionalText(raw.en)
  if (en !== undefined) quest.en = en
  const descEn = optionalText(raw.descEn)
  if (descEn !== undefined) quest.descEn = descEn
  const visibility = optionalText(raw.visibility)
  if (visibility !== undefined) quest.visibility = visibility
  if (typeof raw.repeat === 'number' && raw.repeat >= 0) quest.repeat = raw.repeat
  if (raw.autoClaim === true) quest.autoClaim = true
  return quest
}

export function parseQuestLine(raw: unknown): PackQuestLine | undefined {
  if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id.length === 0 || typeof raw.name !== 'string') return undefined
  const line: PackQuestLine = { id: raw.id, name: raw.name, desc: text(raw.desc), quests: ids(raw.quests) }
  const en = optionalText(raw.en)
  if (en !== undefined) line.en = en
  const descEn = optionalText(raw.descEn)
  if (descEn !== undefined) line.descEn = descEn
  return line
}
