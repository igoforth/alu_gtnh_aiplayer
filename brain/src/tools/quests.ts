// Quest book (BetterQuesting): chapters, quests' descriptions and requirements, a player's progress. These three only
// look and change nothing; the bot pressing buttons in its own quest book is quest-actions.ts.
//
// The quest book's content is static and read from the brain's local packdata (ctx.packdata.quests, see
// quest-book.ts); only "who completed what" is asked from the server.
// Without local quest book data, all three tools fall back to asking the server (quest.lines / quest.search /
// quest.get): the text there is English,
// and it can't be paged. The functions with OnServer below are that fallback.

import { BridgeError } from '../bridge/protocol.ts'
import { formatQuest, formatQuestLines, formatQuestSearch } from './format.ts'
import { findQuestsLocal, getQuestLocal, listQuestLinesLocal } from './quest-book.ts'
import type { FindQuestsInput, QuestLinesData } from './quest-book.ts'
import { int, obj, str } from './schema.ts'
import { ToolFailure, fail } from './types.ts'
import type { Tool, ToolContext, ToolResult } from './types.ts'

export const QUEST_SEARCH_MAX_LIMIT = 60

const player = str('Whose progress (default: your owner, or whoever just talked to you).', { maxLength: 40 })

/**
 * Asks the server with "whose progress to look at". When the model doesn't say whose, it is the default player (the
 * first on the owner list, or whoever just spoke with it);
 * when the quest book doesn't know that default player (say, they have never joined the server), the result is given
 * without progress, with the reason.
 */
async function askQuestBook<T>(
  ctx: ToolContext,
  given: string | undefined,
  call: (player: string | undefined) => Promise<T>,
): Promise<{ res: T; player: string | undefined; note: string }> {
  const explicit = given !== undefined && given.trim().length > 0 ? given.trim() : undefined
  const who = explicit ?? ctx.defaultPlayer?.()
  try {
    return { res: await call(who), player: who, note: '' }
  } catch (e) {
    if (!(e instanceof BridgeError)) throw e
    if (e.code === 'not_found' && /no quest book/i.test(e.message)) {
      throw new ToolFailure('This server has no quest book (BetterQuesting is not installed), so there is nothing to look up.')
    }
    if (e.code === 'not_found' && /knows no player/i.test(e.message) && explicit === undefined && who !== undefined) {
      return { res: await call(undefined), player: undefined, note: `\nNote: the quest book does not know a player named ${who}, so no progress is shown. Give "player" to see someone's progress.` }
    }
    throw e
  }
}

async function findQuestsOnServer(ctx: ToolContext, i: FindQuestsInput): Promise<string> {
  if (i.state === 'unclaimed') {
    throw new ToolFailure(
      'state "unclaimed" is not available: the local quest book data is not loaded, and the game server can only filter by available, complete or locked. Use state "complete": quests whose reward is not collected show as "complete, reward unclaimed".',
    )
  }
  if ((i.page ?? 1) > 1) {
    throw new ToolFailure(
      `Pages are not available: the local quest book data is not loaded, so this search runs on the game server, which returns only the first matches (at most ${QUEST_SEARCH_MAX_LIMIT}). Narrow it down with query, line or state instead.`,
    )
  }
  const query = i.query?.trim() || undefined
  const line = i.line?.trim() || undefined
  const { res, player: who, note } = await askQuestBook(ctx, i.player, (p) => {
    // Filtering by state needs to know whose progress it is
    if (i.state !== undefined && p === undefined) {
      throw new ToolFailure('Filtering by state needs a player whose progress to look at: give "player".')
    }
    return ctx.bridge.questSearch({
      ...(query !== undefined ? { query } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(i.state !== undefined ? { state: i.state } : {}),
      ...(p !== undefined ? { player: p } : {}),
      ...(i.limit !== undefined ? { limit: i.limit } : {}),
    })
  })
  return (
    formatQuestSearch(res, {
      ...(query !== undefined ? { query } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(i.state !== undefined ? { state: i.state } : {}),
      ...(who !== undefined ? { player: who } : {}),
    }) + note
  )
}

/**
 * A library function (not in the list sent to the model: called from programs, and it also runs when the model calls
 * it directly).
 */
export const listQuestLines: Tool = {
  name: 'list_quest_lines',
  brief: '{player?}: quest book chapters, progress -> lines[{name, quests, complete, available}]',
  description:
    "The chapters of the quest book (BetterQuesting), in the book's order, with their Chinese and English names: how many quests each has, and for a player how many are done and how many can be done now. Read-only.",
  inputSchema: obj({ player }),
  async run(ctx, i: { player?: string }): Promise<ToolResult> {
    const book = ctx.packdata?.quests
    if (book) return listQuestLinesLocal(ctx, book, i.player)
    const { res, player: who, note } = await askQuestBook(ctx, i.player, (p) => ctx.bridge.questLines(p))
    const lines = res.lines ?? []
    // The server's book is English and has only one name; data has the same shape as when reading local packdata
    const data: QuestLinesData = {
      ...(typeof res.quests === 'number' ? { quests: res.quests } : {}),
      ...(who !== undefined && lines.some((l) => typeof l.complete === 'number') ? { player: who } : {}),
      lines: lines.map((l) => ({ name: l.name, quests: l.quests, ...(typeof l.complete === 'number' ? { complete: l.complete } : {}), ...(typeof l.available === 'number' ? { available: l.available } : {}) })),
    }
    return { content: formatQuestLines(res, who) + note, data }
  },
}

export const findQuests: Tool = {
  name: 'find_quests',
  description:
    'Find quests in the quest book by words, by chapter and by state, in any mix (state "available" alone: what the player can do right now). Returns id, title, chapter and state, a page at a time.',
  inputSchema: obj({
    query: str('Words that must all be in the title or description (Chinese or English).', { maxLength: 80 }),
    line: str('Part of a chapter name (Chinese or English).', { maxLength: 80 }),
    state: str('available: unlocked and not complete. unclaimed: complete, reward not collected yet.', { enum: ['available', 'complete', 'locked', 'unclaimed'] }),
    player,
    limit: int('Per page (default 20).', { min: 1, max: QUEST_SEARCH_MAX_LIMIT }),
    page: int('Page (default 1).', { min: 1 }),
  }),
  async run(ctx, i: FindQuestsInput) {
    const book = ctx.packdata?.quests
    return book ? findQuestsLocal(ctx, book, i) : findQuestsOnServer(ctx, i)
  },
}

export const getQuest: Tool = {
  name: 'get_quest',
  description:
    'One quest in full: its chapter, the quests it requires (and whether they are done), what each of its tasks asks for (type, items with id/meta and count, whether the items are taken when handed in), its rewards and its description. Take the id from find_quests.',
  inputSchema: obj({ id: str('Quest id as find_quests shows it: a short hex number such as "47", or a UUID.', { maxLength: 40 }), player }, ['id']),
  async run(ctx, i: { id: string; player?: string }) {
    const book = ctx.packdata?.quests
    if (book) return getQuestLocal(ctx, book, i)
    const { res, player: who, note } = await askQuestBook(ctx, i.player, (p) => ctx.bridge.questGet(i.id.trim(), p))
    if (typeof res.name !== 'string') return fail('the quest book returned no quest for that id')
    return formatQuest(res, who) + note
  },
}
