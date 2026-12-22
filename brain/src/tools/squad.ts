// The tools of a squad (docs/SQUAD.md). The bots deal with each other as players do, in whispers and chat, so there are
// only two, both the talk line's: whisper, which reaches a squad-mate in one long piece, and the leader's summon. A bot that
// is in no squad has neither. These only check arguments and pass them on: the work is in agent/squad.ts.

import { BridgeError } from '../bridge/protocol.ts'
import { SquadRefused } from '../store/squad.ts'
import type { SquadRole } from '../store/squad.ts'
import { say, whisper } from './chat.ts'
import { WHISPER_FAILED_RE, WHISPER_MAX_CHARS } from './commands.ts'
import { bool, obj, str } from './schema.ts'
import { fail } from './types.ts'
import type { Tool, ToolContext, ToolResult } from './types.ts'
import { errorText } from '../util.ts'

/** The most one bot can whisper to another at a time (the body's limit for bot.tell). */
export const MATE_WHISPER_MAX_CHARS = 4000

export const summon: Tool = {
  name: 'summon',
  description:
    'Call a member of your squad into the game, or send it out again with leave: true (that cuts off what its body is doing). Outside the game a member waits without costing anything, and hears no whisper. ' +
    'Who is called in is your owner\'s decision: do it when they ask for it, and ask them when you think you need someone. It takes a few seconds; "Current state" shows who is in.',
  inputSchema: obj(
    {
      name: str('The member, by name.'),
      leave: bool(),
      say: {
        // No least length: an empty line is a choice
        type: 'string' as const,
        description: 'What your body says in public chat as you do this, in your speaking style: one short line, under 100 characters. Everyone on the server reads it. Empty: say nothing.',
      },
    },
    ['name', 'say'],
  ),
  async run(ctx, i: { name: string; leave?: boolean; say: string }) {
    if (!ctx.squad) return fail('You are not in a squad.')
    let done: string
    try {
      done = ctx.squad.summon(i.name, i.leave !== true)
    } catch (e) {
      if (e instanceof SquadRefused) return fail(`Not done: ${e.message}.`)
      throw e
    }
    // A line that could not be said takes nothing back: the result tells of both
    if (i.say.trim().length === 0) return done
    try {
      const said = await say.run(ctx, { text: i.say })
      return `${done} ${typeof said === 'string' ? said : said.content}`
    } catch (e) {
      return `${done} The line was not said in chat: ${errorText(e)}.`
    }
  },
}

/**
 * A whisper to a squad-mate goes out through the game's own /tell in one piece (bot.tell): no client has to show it, so
 * it is not held to a chat line. A body from before that sends it as a whisper to a player goes, with that length.
 */
async function whisperToMate(ctx: ToolContext, mate: string, message: string): Promise<ToolResult | string> {
  const text = message.replace(/\r\n?/g, '\n').trim()
  if (text.length === 0) return fail('message is empty')
  if (text.length > MATE_WHISPER_MAX_CHARS) return fail(`Not sent: the message has ${text.length} characters, and a whisper to a bot of your squad holds at most ${MATE_WHISPER_MAX_CHARS}. Shorten it or send it in parts.`)
  let reply: string
  ctx.hooks.commandStart?.()
  try {
    reply = ((await ctx.bridge.botTell(ctx.botName, mate, text)).output ?? []).join(' | ')
  } catch (e) {
    if (!(e instanceof BridgeError)) throw e
    if (e.code === 'unknown_method') {
      if (text.length > WHISPER_MAX_CHARS) return fail(`Not sent: the body on the game server is older than long whispers between bots, so this one holds at most ${WHISPER_MAX_CHARS} characters. Shorten it, or send it in parts.`)
      return whisper.run(ctx, { player: mate, message: text })
    }
    if (e.code === 'offline' || e.code === 'not_found') return fail(`${mate} did not get it: it is not in the game. A whisper does not wait for it.`)
    throw e
  } finally {
    ctx.hooks.commandEnd?.()
  }
  if (WHISPER_FAILED_RE.test(reply)) return fail(`${mate} did not get it. The server replied: ${reply}`)
  ctx.hooks.spoke?.({ kind: 'whisper', to: mate, text })
  return `Whispered to ${mate}.`
}

/** The talk line's whisper in a squad: to a player as ever, to a squad-mate in one long piece. */
const squadWhisper: Tool = {
  name: whisper.name,
  description: `${whisper.description} To another bot of your squad it can be long (up to ${MATE_WHISPER_MAX_CHARS} characters, line breaks kept) and arrives at once. That bot is another player with its own memory and context: it knows only what you write. It must be in the game to get it.`,
  inputSchema: obj({ player: str('Exact name of the player or the bot.'), message: str('What to tell them.') }, ['player', 'message']),
  async run(ctx, i: { player: string; message: string }) {
    const mate = ctx.squad?.mate(i.player)
    return mate !== undefined ? whisperToMate(ctx, mate, i.message) : whisper.run(ctx, i)
  },
}

/**
 * The tools a bot gets on top of its line's own; whisper stands in for the talk line's own. The work line speaks to no
 * one, in a squad or out of it.
 */
export function squadTools(role: SquadRole, line: 'talk' | 'work'): readonly Tool[] {
  if (line === 'work') return []
  return role === 'leader' ? [squadWhisper, summon] : [squadWhisper]
}
