// The tools of a squad (docs/SQUAD.md). The bots deal with each other as players do, in whispers and chat, so there are
// few, all the talk line's: whisper, which reaches a squad-mate in one long piece, and for the leader summon and roster,
// which ask the game server which members it runs (squad.start, squad.stop and squad.list in the protocol). A bot that
// is in no squad has none of them.

import { N_, _ } from '../i18n/agent.ts'
import { BridgeError, SQUAD_JOB_MAX_CHARS, SQUAD_STYLE_MAX_CHARS } from '../bridge/protocol.ts'
import type { SquadCustomization, SquadIdentity, SquadListResult } from '../bridge/protocol.ts'
import { isAccountName, isValidPlayerName } from '../store/config.ts'
import type { SquadRole } from '../store/squad.ts'
import { WHISPER_LISTEN, say, whisper } from './chat.ts'
import { WHISPER_FAILED_RE, WHISPER_MAX_CHARS } from './commands.ts'
import { bool, obj, str } from './schema.ts'
import { fail } from './types.ts'
import type { Tool, ToolContext, ToolResult } from './types.ts'
import { errorText } from '../util.ts'

/** The most one bot can whisper to another at a time (the body's limit for bot.tell). */
export const MATE_WHISPER_MAX_CHARS = 4000

const OLD_BODY = 'the body on the game server predates managed squads, so it cannot start a member, send one out or list them. That takes a newer version of the mod on the game server.'

/** The states in which a member has a process, which is what the cap counts. */
const HAS_PROCESS: readonly SquadIdentity['state'][] = ['starting', 'running', 'restarting', 'stopping']

function agoWords(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000))
  if (minutes < 2) return 'a moment ago'
  if (minutes < 90) return `${minutes} minutes ago`
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} hours ago`
  return `${Math.round(minutes / 1440)} days ago`
}

/** Whether a member runs, in a word. */
function stateWord(m: SquadIdentity): string {
  return m.state === 'restarting' ? 'restarting' : m.state
}

/** One member's state in a few words: whether it runs, and whether its body is in the game. */
function stateWords(m: SquadIdentity, now: number): string {
  switch (m.state) {
    case 'running':
      return m.botOnline === false ? 'running, its body is not in the game' : m.botOnline === true ? 'running, in the game' : 'running'
    case 'restarting':
      return 'restarting after its brain ended unexpectedly'
    case 'failed':
      return `failed${m.error ? ` (${m.error})` : ''}: its brain kept ending and the game server gave up; a start tries again`
    case 'stopped':
      return m.lastStartedAt === undefined ? 'stopped, never started' : `stopped, last started ${agoWords(now - m.lastStartedAt)}`
    default:
      return m.state
  }
}

function countWords(list: SquadListResult): string {
  return `${list.running} of at most ${list.max} members are running`
}

function known(list: SquadListResult): string {
  return list.identities.length > 0 ? `members: ${list.identities.map((m) => `${m.name} (${stateWord(m)})`).join(', ')}` : 'no member is stored yet'
}

/** What the game server answered instead of doing it, for the model; undefined: not a refusal, the caller throws it on. */
function refusal(e: unknown): ToolResult | undefined {
  if (!(e instanceof BridgeError)) return undefined
  if (e.code === 'unknown_method') return fail(`Not done: ${OLD_BODY}`)
  if (e.code === 'busy') return fail(`Not done: the game server is still preparing what a member's brain runs on (${e.message}). It works once that is ready, usually within a few minutes.`)
  if (e.code === 'denied') return fail(`Not done: the game server refused it: ${e.message}.`)
  if (e.code === 'not_found' || e.code === 'bad_request') return fail(`Not done: ${e.message}.`)
  return undefined
}

interface SummonInput extends SquadCustomization {
  name: string
  leave?: boolean
  new?: boolean
  say: string
}

/** What the call asks to set, checked against the body's limits; a string: why it cannot be. */
function customization(i: SummonInput): SquadCustomization | string {
  const out: SquadCustomization = {}
  if (i.job !== undefined) {
    if (i.job.length > SQUAD_JOB_MAX_CHARS) return `job has ${i.job.length} characters, and holds at most ${SQUAD_JOB_MAX_CHARS}`
    out.job = i.job.trim()
  }
  if (i.style !== undefined) {
    if (i.style.length > SQUAD_STYLE_MAX_CHARS) return `style has ${i.style.length} characters, and holds at most ${SQUAD_STYLE_MAX_CHARS}`
    out.style = i.style.trim()
  }
  if (i.skin !== undefined) {
    const skin = i.skin.trim()
    if (skin !== '' && !isAccountName(skin)) return `skin is the name of a Minecraft account (1 to 16 letters, digits or _), and "${i.skin}" is not one`
    out.skin = skin
  }
  return out
}

const COMING = 'the game server starts its brain, and its body comes into the game by itself. "Current state" shows it once it is in; until then it hears no whisper.'

async function summonMember(ctx: ToolContext, i: SummonInput): Promise<ToolResult | string> {
  const squad = ctx.squad
  if (!squad) return fail('You are not in a squad.')
  const name = i.name.trim()
  const list = await ctx.bridge.squadList()
  const now = Date.now()
  const found = list.identities.find((m) => m.name.toLowerCase() === name.toLowerCase())
  const full = (): ToolResult => fail(`Not done: ${countWords(list)}, the most the game server runs at once. One has to be sent out before another can start.`)

  if (i.leave === true) {
    if (!found) return fail(`Not done: there is no member named "${name}" (${known(list)}).`)
    if (!HAS_PROCESS.includes(found.state)) return `${found.name} is not running (${stateWords(found, now)}), so there was nothing to send out.`
    await ctx.bridge.squadStop(found.id)
    squad.log(_('Sent {{name}} out of the game.', { name: found.name }))
    return `${found.name} is sent out: its body leaves the game and its brain ends. Its memory, todo list and settings are kept for the next start.`
  }

  const set = customization(i)
  if (typeof set === 'string') return fail(`Not done: ${set}.`)
  const changed = Object.keys(set)

  if (i.new === true) {
    if (found) return fail(`Not done: a member named ${found.name} exists already (${stateWords(found, now)}). Without new: true, summon starts that one.`)
    if (name.toLowerCase() === ctx.botName.toLowerCase()) return fail(`Not done: ${ctx.botName} is your own name.`)
    if (!isValidPlayerName(name)) return fail(`Not done: "${i.name}" cannot be a player's name: 1 to 16 characters with no spaces, slashes or §.`)
    if (list.running >= list.max) return full()
    const started = await ctx.bridge.squadStart({ create: { name, ...set } })
    squad.log(_('Created {{name}} as a new member of the squad and started it.', { name: started.name }))
    return `${started.name} is created${changed.length > 0 ? ` (with ${changed.join(', ')})` : ''} and starting: ${COMING}`
  }

  if (!found) return fail(`Not done: there is no member named "${name}" (${known(list)}). new: true makes one.`)
  if (HAS_PROCESS.includes(found.state) && found.state !== 'stopping') {
    const later = changed.length > 0 ? ` Nothing was changed: ${changed.join(', ')} take effect when a member starts, so it has to be sent out and started again for that.` : ''
    return `${found.name} is already ${stateWords(found, now)}.${later}`
  }
  if (list.running >= list.max) return full()
  const started = await ctx.bridge.squadStart({ id: found.id, ...(changed.length > 0 ? { set } : {}) })
  squad.log(_('Called {{name}} into the game.', { name: started.name }))
  return `${started.name} is starting${changed.length > 0 ? `, with a new ${changed.join(', ')}` : ''}: ${COMING}`
}

export const summon: Tool = {
  name: 'summon',
  description: N_(
    "Start or stop the other bots of your squad. The game server runs at most 6 of them at a time.\n- name: starts a member that exists (roster lists them). It returns as it was: its own memory, todo list and settings.\n- name, new: true: creates a member that does not exist yet and starts it, with an empty memory. Optional: job (what it mainly does), style (how it speaks), skin (a Minecraft account's name).\n- name, leave: true: sends a member out. Its body leaves the game in the middle of whatever it is doing and its brain ends; its memory and settings stay for the next start.\njob, style and skin given for a member that exists change it from this start on. A member that runs spends model tokens whenever it thinks; one that is out costs nothing and hears no whisper. A start takes a little while; \"Current state\" shows who is in.",
  ),
  inputSchema: obj(
    {
      name: str(N_("The member's name.")),
      leave: bool(),
      new: bool(),
      job: { type: 'string' as const },
      style: { type: 'string' as const },
      skin: { type: 'string' as const },
      say: {
        // No least length: an empty line is a choice
        type: 'string' as const,
        description: N_('What your body says in public chat as you do this, in your speaking style: one short line, under 100 characters. Everyone on the server reads it. Empty: say nothing.'),
      },
    },
    ['name', 'say'],
  ),
  async run(ctx, i: SummonInput) {
    let done: ToolResult | string
    try {
      done = await summonMember(ctx, i)
    } catch (e) {
      const refused = refusal(e)
      if (!refused) throw e
      done = refused
    }
    // What was not done is not announced; a line that could not be said takes nothing back: the result tells of both
    if (typeof done !== 'string' || i.say.trim().length === 0) return done
    try {
      const said = await say.run(ctx, { text: i.say })
      return `${done} ${typeof said === 'string' ? said : said.content}`
    } catch (e) {
      return `${done} The line was not said in chat: ${errorText(e)}.`
    }
  },
}

export const roster: Tool = {
  name: 'roster',
  description: N_('List every member of your squad the game server has stored, running or not: whether each runs and is in the game, its job, and how many run of the most allowed.'),
  inputSchema: obj({}),
  async run(ctx) {
    if (!ctx.squad) return fail('You are not in a squad.')
    let list: SquadListResult
    try {
      list = await ctx.bridge.squadList()
    } catch (e) {
      const refused = refusal(e)
      if (refused) return refused
      throw e
    }
    const now = Date.now()
    if (list.identities.length === 0) return `No member is stored yet; ${countWords(list)}.`
    const lines = list.identities.map((m) => {
      const more = [...(m.job ? [`Job: ${m.job.replace(/\s+/g, ' ').trim()}`] : []), ...(m.skin ? [`Skin: ${m.skin}`] : [])]
      // A job is the owner's own sentence and may end in its own full stop
      const said = more.reduce((line, part) => `${line}${/[.!?。！？]$/.test(line) ? ' ' : '. '}${part}`, '.')
      return `- ${m.name}: ${stateWords(m, now)}${said}`
    })
    return [`${countWords(list)}.`, ...lines].join('\n')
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
  inputSchema: obj({ player: str('Exact name of the player or the bot.'), message: str('What to tell them.'), listen: bool(`${WHISPER_LISTEN} For players only: what a bot says in chat wakes nobody.`) }, ['player', 'message']),
  async run(ctx, i: { player: string; message: string; listen?: boolean }) {
    const mate = ctx.squad?.mate(i.player)
    if (mate === undefined) return whisper.run(ctx, i)
    const res = await whisperToMate(ctx, mate, i.message)
    return typeof res === 'string' && i.listen === true ? `${res} Not listening for its chat lines: ${mate} is a bot, and what a bot says in chat wakes nobody. Its whispers reach you as before.` : res
  },
}

/**
 * The tools a bot gets on top of its line's own; whisper stands in for the talk line's own. The work line speaks to no
 * one, in a squad or out of it.
 */
export function squadTools(role: SquadRole, line: 'talk' | 'work'): readonly Tool[] {
  if (line === 'work') return []
  return role === 'leader' ? [squadWhisper, summon, roster] : [squadWhisper]
}
