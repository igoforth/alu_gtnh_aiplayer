// The quest book's buttons (feedback entry f23): for itself, the bot presses "Detect/Submit", ticks checkboxes and
// presses "Claim", choosing an option first for rewards where one can be chosen.
//
// The quest book's GUI is drawn only in the game client and doesn't exist on the server, so it can't be opened; on
// the client each of its buttons sends the server a message of the quest book's own.
// The body does the client's half for the bot ("Quest book buttons" in docs/PROTOCOL.md): quest.submit / quest.check
// / quest.choose / quest.claim,
// touching only the bot's own progress. Here the numbers the model gives (task N and option N from get_quest, counted
// from 1) are converted to the index the body wants (counted from 0,
// in the same order as quest.get, which is also the order in the local packdata), and after pressing, the visible
// changes are told as they are: what was handed in, what was received, each task,
// and the quest's current state; when a button would be gray on the client, it says why.

import type { PackQuest } from '../packdata/index.ts'
import type { BotTeamsResult, QuestDetail, QuestPressItem, QuestPressResult } from '../bridge/protocol.ts'
import { normalizeQuestId } from '../packdata/index.ts'
import { gameName } from '../packdata/names.ts'
import { formatItem } from './format.ts'
import { partyText } from './quest-book.ts'
import { answered, refusal, unlessRefused } from './refusals.ts'
import { int, must, obj, str } from './schema.ts'
import { ToolFailure, fail } from './types.ts'
import type { Tool, ToolContext, ToolResult } from './types.ts'

/**
 * Once everything was handed in and ticked and all tasks are satisfied, the quest book marks the quest complete only
 * the next time it checks this player (every 3 seconds).
 * Wait at most this long; report the final state if it came, and say truthfully if it didn't. Tests can make it
 * shorter.
 */
export const questSettle = { ms: 4000, pollMs: 500 }

type Action = 'submit' | 'tick' | 'claim' | 'join_party'

interface QuestBookInput {
  id?: string
  action: Action
  task?: number
  choice?: number
  team?: string
}

export function formatBotTeams(botName: string, r: BotTeamsResult): string {
  const lines: string[] = []
  if ((r.joined ?? []).length > 0) lines.push(`Accepted invites for ${botName}: ${r.joined!.join('; ')}.`)
  else lines.push(`No pending team or quest-party invites accepted for ${botName}.`)
  if ((r.notes ?? []).length > 0) lines.push(`Notes: ${r.notes!.join('; ')}.`)
  const status: string[] = []
  if (r.claims?.present) {
    const t = r.claims.team
    status.push(
      `ServerUtilities claims: ${t ? `${t.id}${t.title && t.title !== t.id ? ` ("${t.title}")` : ''}` : 'none'}${
        (r.claims.invites ?? []).length > 0 ? ` (${r.claims.invites!.length} invite(s) pending)` : ''
      }`,
    )
  }
  if (r.gtnhTeam?.present) {
    const t = r.gtnhTeam.team
    status.push(
      `GTNH Team (team wallet & veins): ${t ? `"${t.name}"${t.solo ? ' (solo)' : ` (${t.memberCount ?? '?'} members)`}` : 'none'}${
        (r.gtnhTeam.invites ?? []).length > 0 ? ` (${r.gtnhTeam.invites!.length} invite(s) pending)` : ''
      }`,
    )
  }
  if (r.questParty?.present) {
    const t = r.questParty.team
    status.push(
      `BetterQuesting party (quests & vending unlocks): ${t ? `"${t.name}" (${(t.members ?? []).join(', ')})` : 'none'}${
        (r.questParty.invites ?? []).length > 0 ? ` (${r.questParty.invites!.length} invite(s) pending)` : ''
      }`,
    )
  }
  if (status.length > 0) lines.push(...status.map((s) => `- ${s}`))
  return lines.join('\n')
}

/**
 * What a quest's tasks and rewards look like (only types and required amounts), from the local packdata when there is
 * some, otherwise from the server.
 */
interface Shape {
  tasks: { type: string; wanted: number[] | number | undefined }[]
  rewards: { type: string; options: number }[]
}

async function shapeOf(ctx: ToolContext, id: string): Promise<Shape> {
  // The two write their tasks and rewards the same way
  const q: PackQuest | QuestDetail = ctx.packdata?.quests?.get(id) ?? (await ctx.bridge.questGet(id))
  return {
    tasks: (q.tasks ?? []).map((t) => ({ type: t.type, wanted: wantedOf(t) })),
    rewards: (q.rewards ?? []).map((r) => ({ type: r.type, options: (r.items ?? []).length })),
  }
}

/** The amounts a task asks for: one per item (or fluid), and a single number for kinds such as hunting. */
export function wantedOf(t: { items?: readonly { count: number }[]; fluids?: readonly { mb: number }[]; count?: number }): number[] | number | undefined {
  return t.items?.length ? t.items.map((i) => i.count) : t.fluids?.length ? t.fluids.map((f) => f.mb) : t.count
}

function itemsText(items: readonly QuestPressItem[]): string {
  return items.map((i) => formatItem({ id: i.id, meta: i.meta ?? 0, count: i.count, ...(i.name !== undefined ? { name: i.name } : {}) })).join(', ')
}

const notPressed = (why: string): string => `Not pressed: ${why}. find_quests gives the ids; get_quest numbers the tasks and the options.`

/** The recorded numbers against the required ones: 9/9, 5/5. */
function countedText(progress: number[] | number | undefined, wanted: number[] | number | undefined): string {
  if (progress === undefined) return ''
  if (Array.isArray(progress)) {
    return Array.isArray(wanted) && wanted.length === progress.length ? progress.map((n, k) => `${n}/${wanted[k]}`).join(', ') : progress.join(', ')
  }
  return typeof wanted === 'number' ? `${progress}/${wanted}` : String(progress)
}

function taskLines(r: QuestPressResult, shape: Shape | undefined): string[] {
  const tasks = r.tasks ?? []
  if (tasks.length === 0) return []
  const out = ['Its tasks now:']
  for (const t of tasks) {
    const wanted = shape?.tasks[t.task]?.wanted
    const parts = [t.complete ? 'done' : 'not done']
    if (t.was !== undefined) parts[0] += ` (was ${t.was ? 'done' : 'not done'})`
    if (t.optional === true) parts.push('optional')
    const now = countedText(t.progress, wanted)
    if (now) parts.push(t.progressWas !== undefined ? `${now} (was ${countedText(t.progressWas, wanted)})` : now)
    out.push(`- task ${t.task + 1} (${t.type}): ${parts.join('; ')}`)
  }
  return out
}

/**
 * Waits for the quest book to mark a quest complete whose tasks are all satisfied. Returns the state it reached and
 * how long it took; undefined when it didn't come.
 */
async function settle(ctx: ToolContext, id: string): Promise<{ state: string; ms: number } | undefined> {
  const started = Date.now()
  while (Date.now() - started < questSettle.ms) {
    await new Promise((resolve) => setTimeout(resolve, questSettle.pollMs))
    const q = await unlessRefused(() => ctx.bridge.questGet(id, ctx.botName))
    if (!q) return undefined
    if (typeof q.state === 'string' && q.state.startsWith('complete')) return { state: q.state, ms: Date.now() - started }
  }
  return undefined
}

function pressedText(ctx: ToolContext, r: QuestPressResult, what: string, shape: Shape | undefined, settled: { state: string; ms: number } | undefined | 'not waited'): string {
  // The quest's name is the local packdata's (as in get_quest and find_quests); without it, the English name from the
  // server
  const local = ctx.packdata?.quests?.get(r.quest.id)
  const q = { ...r.quest, name: local ? gameName(local) : r.quest.name }
  const lines: string[] = []
  if (!r.pressed) {
    lines.push(`Not pressed: the ${r.button ?? ''} button of quest ${q.id} "${q.name}" is greyed out in your quest book: ${r.why ?? 'no reason given'}. Its state for you: ${q.state}.`)
    for (const c of r.choices ?? []) {
      lines.push(`Reward ${c.reward + 1} is one to pick: ${c.items.map((i, k) => `option ${k + 1}: ${itemsText([i])}`).join(', ')}. quest_book claim with "choice" picks one and claims.`)
    }
    if (r.party) lines.push(partyText(ctx.botName, r.party))
    return lines.join('\n')
  }
  lines.push(`${what} on quest ${q.id} "${q.name}", for yourself.`)
  if ((r.lost ?? []).length > 0) lines.push(`Handed in (taken from your inventory): ${itemsText(r.lost!)}.`)
  if ((r.gained ?? []).length > 0) lines.push(`Received: ${itemsText(r.gained!)}.`)
  if ((r.dropped ?? []).length > 0) lines.push(`Dropped at your feet (it did not fit in your inventory): ${itemsText(r.dropped!)}.`)
  if (r.xp) lines.push(`Experience: level ${r.xp.levelWas} → ${r.xp.level} (points ${r.xp.pointsWas} → ${r.xp.points}).`)
  if ((r.alsoComplete ?? []).length > 0) lines.push(`The reward also completed: ${r.alsoComplete!.map((o) => `quest ${o.id} "${o.name}"`).join(', ')}.`)
  lines.push(...taskLines(r, shape))
  let state = `Its state for you: ${q.state}${q.was !== undefined ? ` (was ${q.was})` : ''}.`
  if (r.tasksDone === true && settled !== 'not waited') {
    state =
      settled !== undefined
        ? `Its tasks are all done; the quest book marked the quest ${settled.state} ${(settled.ms / 1000).toFixed(1)} s later.`
        : `Its tasks are all done, but the quest book had not marked the quest complete within ${questSettle.ms / 1000} s (it checks each player every 3 s): state for you still ${q.state}. get_quest shows it once it has.`
  }
  lines.push(state)
  const changed = (r.lost ?? []).length + (r.gained ?? []).length + (r.dropped ?? []).length > 0 || (r.tasks ?? []).some((t) => t.was !== undefined || t.progressWas !== undefined) || q.was !== undefined
  if (!changed && r.note === undefined && r.chosen === undefined) {
    lines.push('Nothing changed: nothing was taken from or given to you, and no task moved. get_quest with your own name as "player" shows what each task still needs.')
  }
  if ((r.said ?? []).length > 0) lines.push(`The game said: ${r.said!.join(' | ')}`)
  if (r.note !== undefined) lines.push(`Note: ${r.note}.`)
  if (r.party) lines.push(partyText(ctx.botName, r.party))
  return lines.join('\n')
}

const pressRefusal = refusal({
  busy: 'A task of yours is running: the quest book is used while you have no task. Wait for it to end (or cancel_task), then press it.',
  unknown_method: "The body on the game server is older than the quest book's buttons: it cannot press them.",
  not_found: (why) => (/no quest book/i.test(why) ? 'This server has no quest book (BetterQuesting is not installed).' : notPressed(why)),
  bad_request: notPressed,
})

export const questBook: Tool = {
  name: 'quest_book',
  description:
    'Press buttons of your own quest book (BetterQuesting): "submit" (Detect/Submit: hands in carried items), "tick" (a checkbox task), "claim" (rewards; give "choice" to pick one), or "join_party" (accept pending quest-party, GTNH Team and claim-team invites; no "id" needed). Numbers as get_quest shows them. Only while no task runs. Details: quests manual.',
  inputSchema: obj({
    id: str('Quest id, as find_quests shows it (required for submit/tick/claim).', { maxLength: 40 }),
    action: must(str(undefined, { enum: ['submit', 'tick', 'claim', 'join_party'] })),
    task: int('tick: the task number (default: its only checkbox).', { min: 1 }),
    choice: int('claim: the option to pick.', { min: 1 }),
  }),
  async run(ctx: ToolContext, i: QuestBookInput): Promise<ToolResult> {
    const bot = ctx.botName
    if (i.action === 'join_party') {
      return answered(
        async () => {
          const res = await ctx.bridge.botTeams(bot, { action: 'join', ...(i.team ? { team: i.team } : {}) })
          ctx.questProgress?.forget(bot)
          return { content: formatBotTeams(bot, res), data: res }
        },
        (e) => (e instanceof ToolFailure ? fail(e.message) : pressRefusal(e)),
      )
    }
    if (!i.id || i.id.trim().length === 0) return fail('"id" (quest id) is required for submit, tick, and claim.')
    const id = normalizeQuestId(i.id)
    return answered(async () => {
      let shape: Shape | undefined
      let r: QuestPressResult
      let what: string
      let chosen: QuestPressResult | undefined
      if (i.action === 'submit') {
        // How many the tasks need is only used to write numbers as 3/9; not being able to ask doesn't hold up
        // pressing
        shape = await unlessRefused(() => shapeOf(ctx, id))
        r = await ctx.bridge.questSubmit(bot, id)
        what = 'Pressed Detect/Submit'
      } else if (i.action === 'tick') {
        shape = await shapeOf(ctx, id)
        const boxes = shape.tasks.flatMap((t, k) => (t.type === 'checkbox' ? [k] : []))
        let task: number
        if (i.task !== undefined) {
          task = i.task - 1
          if (task >= shape.tasks.length) throw new ToolFailure(`Quest ${id} has ${shape.tasks.length} task(s); there is no task ${i.task}.`)
          if (shape.tasks[task]!.type !== 'checkbox') {
            throw new ToolFailure(`Task ${i.task} of quest ${id} is a ${shape.tasks[task]!.type} task, not a checkbox${boxes.length > 0 ? `; its checkbox is task ${boxes.map((k) => k + 1).join(', ')}` : ''}.`)
          }
        } else {
          if (boxes.length === 0) throw new ToolFailure(`Quest ${id} has no checkbox task (its tasks: ${shape.tasks.map((t, k) => `${k + 1} ${t.type}`).join(', ')}).`)
          if (boxes.length > 1) throw new ToolFailure(`Quest ${id} has several checkboxes (tasks ${boxes.map((k) => k + 1).join(', ')}): give "task".`)
          task = boxes[0]!
        }
        r = await ctx.bridge.questCheck(bot, id, task)
        what = `Ticked task ${task + 1}`
      } else {
        if (i.choice !== undefined) {
          shape = await shapeOf(ctx, id)
          const picks = shape.rewards.flatMap((rw, k) => (rw.type === 'choice' ? [k] : []))
          if (picks.length === 0) throw new ToolFailure(`Quest ${id} has no reward to pick from; claim it without "choice".`)
          if (picks.length > 1) throw new ToolFailure(`Quest ${id} has several rewards to pick from (rewards ${picks.map((k) => k + 1).join(', ')}); this tool picks in one only.`)
          const reward = picks[0]!
          const options = shape.rewards[reward]!.options
          if (i.choice > options) throw new ToolFailure(`Reward ${reward + 1} of quest ${id} has ${options} option(s); there is no option ${i.choice}.`)
          chosen = await ctx.bridge.questChoose(bot, id, reward, i.choice - 1)
        }
        r = await ctx.bridge.questClaim(bot, id)
        what = 'Pressed Claim'
      }
      ctx.questProgress?.forget(bot)
      const waited = r.pressed && r.tasksDone === true && !r.quest.state.startsWith('complete') ? await settle(ctx, id) : 'not waited'
      if (waited !== 'not waited') ctx.questProgress?.forget(bot)
      const lines: string[] = []
      if (chosen?.chosen) {
        const c = chosen.chosen
        const note = chosen.note !== undefined ? ` ${chosen.note.charAt(0).toUpperCase()}${chosen.note.slice(1)}.` : ''
        lines.push(`Picked option ${c.choice + 1} of reward ${c.reward + 1}${c.item ? ` (${itemsText([c.item])})` : ''}.${note}`)
      }
      lines.push(pressedText(ctx, r, what, shape, waited))
      const data = { ...r, ...(chosen ? { chosen: chosen.chosen } : {}), ...(waited !== 'not waited' ? { settled: waited ?? null } : {}) }
      return { content: lines.join('\n'), data }
    }, (e) => (e instanceof ToolFailure ? fail(e.message) : pressRefusal(e)))
  },
}
