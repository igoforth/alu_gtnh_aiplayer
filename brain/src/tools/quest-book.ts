// The half of the quest book tools that reads local packdata: the content comes from ctx.packdata.quests, who
// completed what is asked from the server (quest.progress),
// and completed / available now / locked is worked out here from the prerequisites.

import { BridgeError } from '../bridge/protocol.ts'
import type { QuestDetail, QuestParty } from '../bridge/protocol.ts'
import type { PackItem, PackQuest, PackQuestReward, PackQuestTask, QuestBook, QuestState } from '../packdata/index.ts'
import { isQuestId, normalizeQuestId } from '../packdata/index.ts'
import { gameDescription, gameName, otherName } from '../packdata/names.ts'
import { compactJson, dimName, formatPos, questFilterText, questItemText } from './format.ts'
import { QuestProgressCache } from './quest-progress.ts'
import { given } from './given.ts'
import { unlessRefused } from './refusals.ts'
import { ToolFailure, fail } from './types.ts'
import type { ToolContext, ToolResult } from './types.ts'

export const QUEST_SEARCH_DEFAULT_LIMIT = 20
/**
 * Descriptions longer than this are cut with a note (the longest Chinese ones are a little over two thousand
 * characters, while some English originals are over five thousand).
 */
export const QUEST_DESCRIPTION_MAX_CHARS = 4000
const NBT_SHOWN_CHARS = 120

interface Progress {
  /** Whose progress is shown; undefined when there is no progress to show. */
  player?: string
  done?: ReadonlySet<string>
  /** Completed, with rewards not claimed yet. */
  unclaimed?: ReadonlySet<string>
  /** Done before, and to be done over now. */
  again?: ReadonlySet<string>
  /** Why it couldn't be shown although there was someone to look at. */
  why?: string
  /** A note added after the result (when no progress could be shown). */
  note: string
}

/**
 * Whose progress to look at: the player the model named; without one, the default player (the first on the owner
 * list, or whoever just spoke with it).
 * Not being able to get the progress (the server has never seen this person, the game can't be reached, the mod is
 * too old) isn't a failure: the quests' content is given as usual, only without progress and with the reason.
 */
async function progressFor(ctx: ToolContext, given: string | undefined): Promise<Progress> {
  const who = given !== undefined && given.trim().length > 0 ? given.trim() : ctx.defaultPlayer?.()
  if (who === undefined) return { note: '' }
  const source = ctx.questProgress ?? new QuestProgressCache(ctx.bridge, () => ctx.now(), 0)
  try {
    const progress = await source.get(who)
    if (progress.known) return { player: who, done: progress.done, unclaimed: progress.unclaimed, again: progress.again, note: '' }
    const why = `the game server has never seen a player named ${who}`
    return { why, note: `\nNote: ${why}, so no progress is shown. Give "player" to see someone's progress.` }
  } catch (e) {
    if (!(e instanceof BridgeError)) throw e
    const why =
      e.code === 'unknown_method'
        ? "the game server's mod is too old to report quest progress"
        : e.code === 'not_found' && /no quest book/i.test(e.message)
          ? 'this server has no quest book (BetterQuesting is not installed)'
          : `the game server could not be asked who completed what (${e.code}: ${e.message})`
    return { why, note: `\nNote: ${why}, so no progress is shown. What the quests say is still right.` }
  }
}

/**
 * The data list_quest_lines gives programs: an entry per chapter; complete / available are there only when some
 * player's progress can be seen.
 */
export interface QuestLinesData {
  /** How many quests the quest book has in all. */
  quests?: number
  /** Whose progress is shown; absent when there is no progress to show. */
  player?: string
  lines: { name: string; en?: string; quests: number; complete?: number; available?: number }[]
  /** How many quests are completed with rewards not claimed yet (when there is progress). */
  unclaimed?: number
}

export async function listQuestLinesLocal(ctx: ToolContext, book: QuestBook, given: string | undefined): Promise<ToolResult> {
  const progress = await progressFor(ctx, given)
  const { done } = progress
  const data: QuestLinesData = { quests: book.size, ...(done && progress.player !== undefined ? { player: progress.player } : {}), lines: [] }
  const head =
    `The quest book has ${book.size} quests in ${book.lines.length} chapters, in the book's order. ` +
    (done
      ? `Progress of ${progress.player} per chapter: done / can be done now / total.`
      : `Quests per chapter${progress.why === undefined ? ' (no player given, so no progress)' : ''}:`)
  const rows = book.lines.map((line) => {
    const other = otherName(line)
    const name = other ? `${gameName(line)} (${other})` : gameName(line)
    const entry: QuestLinesData['lines'][number] = { name: gameName(line), ...(line.en ? { en: line.en } : {}), quests: line.quests.length }
    data.lines.push(entry)
    if (!done) return `- ${name}: ${line.quests.length}`
    const { complete, available } = book.progressOf(line, done, progress.again)
    entry.complete = complete
    entry.available = available
    return `- ${name}: ${complete} / ${available} / ${line.quests.length}`
  })
  // Rewards not claimed: remind the owner to claim them
  const waiting = done ? book.find({ state: 'unclaimed', done, ...(progress.unclaimed ? { unclaimed: progress.unclaimed } : {}), ...(progress.again ? { again: progress.again } : {}) }).matches.length : 0
  const rewards = waiting > 0 ? `\n${waiting} finished quest(s) still have a reward ${progress.player} has not collected: find_quests with state "unclaimed" lists them.` : ''
  if (done) data.unclaimed = waiting
  return { content: `${head}\n${rows.join('\n')}${rewards}${progress.note}`, data }
}

export interface FindQuestsInput {
  query?: string
  line?: string
  state?: string
  player?: string
  limit?: number
  page?: number
}

export async function findQuestsLocal(ctx: ToolContext, book: QuestBook, i: FindQuestsInput): Promise<ToolResult | string> {
  const query = i.query?.trim() || undefined
  const line = i.line?.trim() || undefined
  const state = i.state as QuestState | 'unclaimed' | undefined
  const progress = await progressFor(ctx, i.player)
  if (state !== undefined && !progress.done) {
    // Filtering by state needs to know whose progress it is
    throw new ToolFailure(
      progress.why === undefined ? 'Filtering by state needs a player whose progress to look at: give "player".' : `Cannot filter by state: ${progress.why}.`,
    )
  }
  const found = book.find({
    ...given({ query, line, state }, 'query', 'line', 'state'),
    ...given(progress, 'done', 'unclaimed', 'again'),
  })
  if (found.lines && found.lines.length === 0) {
    return fail(`No chapter of the quest book has "${line}" in its name (Chinese or English). The library function list_quest_lines shows the chapters.`)
  }

  const what = questFilterText(given({ state, line, query, player: progress.player }, 'state', 'line', 'query', 'player'))
  const left =
    found.outsideBook > 0 ? `\n${found.outsideBook} more fit but are left out: internal quests that are in no chapter, which the book never shows.` : ''
  const total = found.matches.length
  if (total === 0) return `No quest matches${what}.${left}${progress.note}`

  const limit = i.limit ?? QUEST_SEARCH_DEFAULT_LIMIT
  const pages = Math.ceil(total / limit)
  const page = i.page ?? 1
  if (page > pages) return fail(`There is no page ${page}: ${total} quest(s) match${what}, which is ${pages} page(s) of ${limit}.`)
  const start = (page - 1) * limit
  const shown = found.matches.slice(start, start + limit)
  const head =
    pages === 1
      ? `${total} quest(s) match${what}:`
      : `${total} quests match${what}. This is page ${page} of ${pages} (quests ${start + 1}-${start + shown.length})${
          page < pages ? `; pass page ${page + 1} for the next ones, or narrow it down with query, line or state` : ''
        }.`
  const rows = shown.map((m) => {
    const marks = bookMarks(m.quest, m.state, m.unclaimed === true)
    return `- ${m.quest.id} "${gameName(m.quest)}" [${gameName(m.line)}]${m.quest.main ? ' (main)' : ''}${m.state ? `: ${m.state}${m.unclaimed ? UNCLAIMED : ''}${m.again ? AGAIN : ''}` : ''}${marks.length > 0 ? ` {${marks.join(', ')}}` : ''}`
  })
  const marked = rows.some((r) => r.endsWith('}'))
  const legend = marked ? `; {…}: what is done by hand in the quest book: "hand in" (Detect/Submit takes items), "tick" (a checkbox), "pick one" (a reward to choose)` : ''
  return `${head} (id "title" [chapter]: state; "(main)" marks the main line${legend})\n${rows.join('\n')}${left}${progress.note}`
}

/**
 * What in this quest the player has to press by hand in the book: tasks that take the items handed in (they are only
 * handed in by "Detect/Submit"), checkboxes, choosing one of several rewards.
 * Once completed, handing in and ticking aren't mentioned; once the reward is claimed, choosing isn't. Without
 * progress (the state is unknown) everything is mentioned.
 */
export function bookMarks(quest: PackQuest, state: QuestState | undefined, unclaimed: boolean): string[] {
  const marks: string[] = []
  const open = state !== 'complete'
  if (open && quest.tasks.some((t) => t.consume === true)) marks.push('hand in')
  if (open && quest.tasks.some((t) => t.type === 'checkbox')) marks.push('tick')
  if ((open || unclaimed) && quest.rewards.some((r) => r.type === 'choice')) marks.push('pick one')
  return marks
}

/** An item a quest asks for or gives as a reward; with its display name when there is an item table. */
function itemText(ctx: ToolContext, item: PackItem, withNbt: boolean): string {
  const info = item.id !== undefined ? ctx.packdata?.items?.get(item.id, item.meta) : undefined
  const name = info ? gameName(info) : undefined
  let s = questItemText({
    count: item.count,
    ...given(item, 'id', 'meta', 'ore'),
    ...(name !== undefined ? { name } : {}),
  })
  if (withNbt && item.nbt !== undefined) s += ` with NBT ${compactJson(item.nbt, NBT_SHOWN_CHARS)}`
  return s
}

function locationText(l: NonNullable<PackQuestTask['location']>): string {
  const where = `${dimName(l.dim)}${l.name ? ` "${l.name}"` : ''}`
  let s =
    l.range !== undefined && l.x !== undefined && l.y !== undefined && l.z !== undefined
      ? `be within ${l.range} block(s) of ${formatPos({ x: l.x, y: l.y, z: l.z })} in ${where}`
      : `be in ${where}`
  if (l.biome !== undefined) s += `, in biome ${l.biome}`
  if (l.structure) s += `, inside a "${l.structure}" structure`
  return l.invert ? `NOT ${s}` : s
}

/**
 * How a task looks for this player on the server's side (quest.get with player): completed or not, and the recorded
 * numbers.
 */
type TaskStatus = NonNullable<QuestDetail['tasks']>[number]

/**
 * The recorded numbers against the required ones: one per item (or fluid), and a single number for kinds such as
 * hunting.
 */
function progressText(t: PackQuestTask, status: TaskStatus): string {
  const p = status.progress
  if (Array.isArray(p)) {
    const wanted = (t.items ?? []).length > 0 ? (t.items ?? []).map((i) => i.count) : (t.fluids ?? []).map((f) => f.mb)
    if (wanted.length !== p.length) return `counted ${p.join(', ')}`
    return p.map((n, k) => `${n}/${wanted[k]}`).join(', ')
  }
  if (typeof p === 'number') return t.count !== undefined ? `${p}/${t.count}` : `counted ${p}`
  return ''
}

function statusText(t: PackQuestTask, status: TaskStatus | undefined): string {
  if (!status || typeof status.complete !== 'boolean') return ''
  const counted = progressText(t, status)
  return status.complete ? ` [done${counted ? `: ${counted}` : ''}]` : ` [not done${counted ? `; so far ${counted}` : ''}]`
}

function taskLine(ctx: ToolContext, t: PackQuestTask, n: number, status?: TaskStatus): string {
  const notes: string[] = []
  if (t.type.startsWith('optional')) notes.push('optional')
  const items = t.items ?? []
  const fluids = t.fluids ?? []
  if (t.consume !== undefined && items.length + fluids.length > 0) {
    const what = items.length > 0 ? 'the items are' : 'the fluid is'
    notes.push(t.consume ? `${what} taken when handed in` : `${what} kept`)
  }
  if (t.anyOne && items.length > 1) notes.push('any one of these is enough')
  if (t.allow) notes.push(`the player has to make it (${t.allow.join(' or ') || 'no way is allowed'})`)
  const wants: string[] = [
    // For tasks that ignore NBT, the NBT is just that of the sample shown in the quest book, and mentioning it would
    // mislead
    ...items.map((i) => itemText(ctx, i, t.ignoreNBT !== true)),
    ...fluids.map((f) => `${f.mb} mB ${f.fluid}`),
  ]
  if (typeof t.target === 'string') {
    const n = `${t.count ?? 1}× ${t.target}`
    wants.push(t.type === 'hunt' ? `kill ${n}` : `be ${t.range !== undefined ? `within ${t.range} block(s) of` : 'near'} ${n}`)
  }
  if (t.location) wants.push(locationText(t.location))
  if (wants.length === 0) wants.push(t.type === 'checkbox' ? 'nothing to bring: the player ticks it in the quest book' : '(nothing more is recorded about it)')
  return `- task ${n}: ${[t.type, ...notes].join(', ')}: ${wants.join(', ')}${statusText(t, status)}`
}

/** chosen: which of the rewards this player has currently chosen (counted from 0, given by the server). */
function rewardLine(ctx: ToolContext, book: QuestBook, r: PackQuestReward, n: number, chosen?: number): string {
  const head = `- reward ${n}: ${r.type}`
  const items = (r.items ?? []).map((i) => itemText(ctx, i, true))
  if (r.quest !== undefined) {
    const other = book.get(r.quest)
    return `${head}: also completes quest ${r.quest}${other ? ` "${gameName(other)}"` : ''}`
  }
  if (items.length === 0 && r.amount !== undefined) return `${head}: ${r.amount} ${r.levels ? 'level(s)' : 'point(s)'}`
  if (items.length === 0) return head
  if (r.type !== 'choice') return `${head}: ${items.join(', ')}`
  const picked = chosen !== undefined && chosen >= 0 && chosen < items.length ? `; chosen now: option ${chosen + 1}` : ''
  return `${head} (the player picks one): ${items.map((text, k) => `option ${k + 1}: ${text}`).join(', ')}${picked}`
}

/** Game ticks → a duration for people to read (20 ticks a second). */
function ticksText(ticks: number): string {
  const minutes = ticks / 1200
  if (minutes >= 60) return `${+(minutes / 60).toFixed(1)} h`
  if (minutes >= 1) return `${+minutes.toFixed(1)} min`
  return `${+(ticks / 20).toFixed(1)} s`
}

/** Written the same way as on the path that asks the server: complete, reward unclaimed. */
const UNCLAIMED = ', reward unclaimed'
const AGAIN = ', repeatable (done before, can be done again)'

const STATE_NOTES: Record<QuestState, string> = {
  complete: '',
  available: ' (unlocked, not complete yet)',
  locked: ' (its requirements are not met yet)',
}

function requiresHead(quest: PackQuest): string {
  if (quest.pre.length === 1 || quest.logic === 'AND') return 'Requires these quests to be complete first:'
  if (quest.logic === 'OR') return 'Requires any one of these quests to be complete first:'
  if (quest.logic === 'XOR') return 'Requires exactly one of these quests to be complete (no more than one):'
  return `Unlocks by the rule ${quest.logic} over these quests:`
}

/**
 * A player's quest book party: ticking and handing in count for the whole party; whether claiming does depends on the
 * server's settings.
 */
export function partyText(player: string, party: QuestParty): string {
  const others = (party.members ?? []).filter((m) => m.toLowerCase() !== player.toLowerCase())
  const claimRule =
    party.claimForAll === true
      ? 'a claim marks the reward claimed for every member.'
      : party.humans === 0
        ? 'this all-bot party has 1 shared reward slot per quest across the squad (once one bot claims a quest reward, it is marked claimed for all members).'
        : `bots share the human members' reward claims${typeof party.rewardShares === 'number' ? ` (${party.rewardShares} per quest)` : ''} rather than adding extra copies (claiming as a bot uses an unclaimed human member's reward slot; an all-bot party with no humans gets 1 shared slot).`
  return `${player} is in the quest book party "${party.name ?? ''}"${others.length > 0 ? ` with ${others.join(', ')}` : ''}: a tick or a hand-in counts for the whole party; ${claimRule}`
}

function formatLocalQuest(ctx: ToolContext, book: QuestBook, quest: PackQuest, progress: Progress, detail?: QuestDetail): string {
  const out: string[] = []
  const chapters = book.linesOf(quest).map((l) => `"${gameName(l)}"`)
  const otherTitle = otherName(quest)
  let head = `Quest ${quest.id} "${gameName(quest)}"${otherTitle ? ` (${otherTitle})` : ''}, `
  head += chapters.length === 0 ? 'in no chapter (an internal quest the book never shows).' : `chapter${chapters.length > 1 ? 's' : ''} ${chapters.join(', ')}.`
  if (quest.main) head += ' On the main line.'
  if (quest.visibility === 'SECRET') head += ' Secret: the book hides it until it is unlocked.'
  if (quest.repeat !== undefined) head += quest.repeat > 0 ? ` Repeatable: can be done again ${ticksText(quest.repeat)} after it was completed.` : ' Repeatable.'
  if (progress.done) {
    const state = book.state(quest, progress.done, progress.again)
    const unclaimed = state === 'complete' && progress.unclaimed?.has(quest.id) === true
    head += ` State for ${progress.player}: ${state}${unclaimed ? `${UNCLAIMED} (done; the reward has not been collected)` : progress.again?.has(quest.id) ? AGAIN : STATE_NOTES[state]}.`
  }
  out.push(head)
  if (detail?.buttons && progress.player !== undefined) {
    const b = detail.buttons
    const yours = progress.player.toLowerCase() === ctx.botName.toLowerCase() ? ' (quest_book presses them for you)' : ''
    out.push(
      `The quest's buttons in ${progress.player}'s quest book now: Detect/Submit ${b.submit === true ? 'can be pressed' : 'is greyed out'}, Claim ${b.claim === true ? 'can be pressed' : 'is greyed out'}${yours}.`,
    )
  }
  if (detail?.party && progress.player !== undefined) out.push(partyText(progress.player, detail.party))

  if (quest.pre.length > 0) {
    out.push(requiresHead(quest))
    for (const id of quest.pre) {
      const other = book.get(id)
      if (!other) out.push(`- ${id} (not in the quest book, so it can never be complete)`)
      else out.push(`- ${id} "${gameName(other)}"${progress.done ? (progress.done.has(id) ? ': done' : ': NOT done') : ''}`)
    }
  }

  if (quest.tasks.length === 0) out.push('Tasks: none listed.')
  else out.push(quest.taskLogic === 'OR' && quest.tasks.length > 1 ? 'Tasks (any one of them completes the quest):' : 'Tasks (what the quest asks for):')
  // The server's tasks and rewards are in the same order as the local packdata (both the quest book's own), so they
  // are matched by position; when the numbers differ they aren't used
  const tasks = detail?.tasks?.length === quest.tasks.length ? detail.tasks : undefined
  const rewards = detail?.rewards?.length === quest.rewards.length ? detail.rewards : undefined
  quest.tasks.forEach((t, k) => out.push(taskLine(ctx, t, k + 1, tasks?.[k])))

  if (quest.rewards.length > 0) {
    out.push('Rewards:')
    quest.rewards.forEach((r, k) => out.push(rewardLine(ctx, book, r, k + 1, rewards?.[k]?.chosen)))
  }

  // The description goes last: what comes before it is the hard information needed to get things done, and
  // descriptions are long
  const desc = gameDescription(quest)
  if (desc.length > 0) {
    const cut = desc.length > QUEST_DESCRIPTION_MAX_CHARS
    out.push('Description:')
    out.push(cut ? `${desc.slice(0, QUEST_DESCRIPTION_MAX_CHARS)}\n…[the description goes on for ${desc.length - QUEST_DESCRIPTION_MAX_CHARS} more characters]` : desc)
  }
  return out.join('\n')
}

export async function getQuestLocal(ctx: ToolContext, book: QuestBook, i: { id: string; player?: string }): Promise<ToolResult | string> {
  const id = normalizeQuestId(i.id)
  const quest = book.get(id)
  if (!quest) {
    return fail(
      isQuestId(id)
        ? `There is no quest with id ${id} in the quest book. Take the id from find_quests.`
        : `"${i.id.trim()}" is not a quest id (a short hex number such as "47", or a UUID). Find the quest with find_quests first.`,
    )
  }
  const progress = await progressFor(ctx, i.player)
  const detail = progress.player !== undefined ? await playerDetail(ctx, quest.id, progress.player) : undefined
  return formatLocalQuest(ctx, book, quest, progress, detail) + progress.note
}

/**
 * How this quest looks for this player has to be asked from the server (quest.get with player): whether each task is
 * completed, the recorded numbers, which reward was chosen,
 * whether the two buttons can be pressed, whether they are in a party. When it can't be asked (an old body, no
 * connection) that is left out and the quest's content is given as usual.
 */
function playerDetail(ctx: ToolContext, id: string, player: string): Promise<QuestDetail | undefined> {
  return unlessRefused(() => ctx.bridge.questGet(id, player))
}
