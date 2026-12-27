import { _ } from '../i18n/agent.ts'
import { flattenChatText, normalizeChatText, splitChatText } from './chat-chunk.ts'
import { COMMANDS, COMMAND_MAX_CHARS, PLAYER_NAME_RE, SAY_LINE_CHARS, SAY_MAX_CHARS, WHISPER_ECHO_RE, WHISPER_FAILED_RE, WHISPER_MAX_CHARS } from './commands.ts'
import type { BridgeApi } from '../bridge/api.ts'
import { arr, bool, must, obj, str } from './schema.ts'
import { fail } from './types.ts'
import type { Tool, ToolContext } from './types.ts'

/**
 * Chat is a single line: line breaks are collapsed to spaces. A leading / is removed: if the body implements bot.chat
 * as "the player sent a chat message", content starting with / would be run as a command, bypassing the command
 * allow-list.
 */
export function cleanChatText(text: string, max: number): string {
  const oneLine = text
    .replace(/\s*[\r\n]+\s*/g, ' ')
    .replace(/[\u0000-\u001f\u007f\u00a7]/g, '')
    .trim()
    .replace(/^\/+\s*/, '')
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine
}

/**
 * Splits text into pieces of at most size characters (in UTF-16 length, counted as the body does), balancing the
 * lines, without cutting words or leaving orphans.
 */
export function chunks(text: string, size: number): string[] {
  return splitChatText(text, { limit: size })
}

/**
 * Chat can't display markdown: the marks for bold, italics, inline code, code fences, headings, quotes and list
 * bullets are removed and the text stays; links keep their text and address.
 * Only paired emphasis marks are removed; asterisks in formulas (2*3*4) and underscores in item ids are left alone.
 */
export function plainChat(text: string): string {
  return text
    .replace(/```[^\n]*\n?/g, '')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/^[ \t]*[-*+•][ \t]+/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/(?<![*\w])\*([^*\s][^*\n]*?)\*(?![*\w])/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\[([^\]\n]+)\]\((https?:[^)\s]+)\)/g, '$1 $2')
}

/**
 * The outcome of speaking in public chat: what was sent, how many lines the body says it became, whether it was cut
 * or lost lines.
 */
export interface Spoken {
  /** The cleaned text actually handed to the body. */
  text: string
  /**
   * empty: nothing was left after cleaning, so nothing was sent; sent: it was sent (possibly with the end cut or
   * later lines lost); unsent: not a single line was queued.
   */
  outcome: 'empty' | 'sent' | 'unsent'
  /** How many lines the body says it became (older bodies don't say). */
  lines?: number
  cutChars: number
  droppedLines: number
}

/**
 * Says something in public chat (the talk line's say, and what the program says on its behalf, both go through here):
 * removes markdown marks, collapses to one line, and hands it to the body.
 * How it is split into lines and whether it is cut is up to the body; its answer says so and is passed back as it is.
 * Throws a BridgeError when the body is offline or the bridge is down.
 */
export async function speakInChat(bridge: BridgeApi, botName: string, text: string): Promise<Spoken> {
  const normalized = normalizeChatText(plainChat(text))
  const logical = flattenChatText(normalized)
  if (logical.length === 0) return { text: '', outcome: 'empty', cutChars: 0, droppedLines: 0 }
  const wire = chunks(normalized, SAY_LINE_CHARS).join('\n') || logical
  // Bot.java checks MAX_SAY_CHARS against the raw string including '\n': for CJK-heavy
  // 991-1000 char messages where '\n' didn't replace spaces, fall back to the unsplit line
  // so no characters are spuriously truncated.
  const payload = logical.length <= SAY_MAX_CHARS && wire.length > SAY_MAX_CHARS ? logical : wire
  const sent = await bridge.botChat(botName, payload)
  const lines = typeof sent.lines === 'number' ? sent.lines : undefined
  const [cutChars, droppedLines] = [sent.cutChars, sent.droppedLines].map((n) => (typeof n === 'number' && n > 0 ? n : 0)) as [number, number]
  return { text: logical, outcome: lines === 0 && droppedLines > 0 ? 'unsent' : 'sent', ...(lines !== undefined ? { lines } : {}), cutChars, droppedLines }
}

/**
 * What was unusual about speaking this time (not sent, end cut, lines lost), as one sentence (for the model, and also
 * logged); undefined when everything is normal.
 */
export function spokenTrouble(s: Spoken): string | undefined {
  if (s.outcome === 'unsent') {
    return s.droppedLines === 1
      ? _('Nothing of this was said: too many of your chat lines are still waiting to be sent, so its 1 line could not be queued. Say it again in a few seconds.')
      : _('Nothing of this was said: too many of your chat lines are still waiting to be sent, so its {{lines}} lines could not be queued. Say it again in a few seconds.', { lines: s.droppedLines })
  }
  const sent = s.lines === undefined ? '' : s.lines === 1 ? _(', sent as 1 line this time') : _(', sent as {{lines}} lines this time', { lines: s.lines })
  const limits = { max: SAY_MAX_CHARS, perLine: SAY_LINE_CHARS, sent }
  const notes: string[] = []
  if (s.cutChars === 1) notes.push(_('the last character was cut off (at most {{max}} characters at a time, {{perLine}} to a line{{sent}})', limits))
  else if (s.cutChars > 1) notes.push(_('the last {{chars}} characters were cut off (at most {{max}} characters at a time, {{perLine}} to a line{{sent}})', { chars: s.cutChars, ...limits }))
  if (s.droppedLines === 1) notes.push(_('the last line was not sent (too many of your chat lines are still waiting to be sent)'))
  else if (s.droppedLines > 1) notes.push(_('the last {{lines}} lines were not sent (too many of your chat lines are still waiting to be sent)', { lines: s.droppedLines }))
  return notes.length > 0 ? _('Not all of this was said: {{notes}}. What was not said can be said later.', { notes: notes.join(_('; ')) }) : undefined
}

/**
 * A message without the speaker's own name at its start ("Beta: on my way"): the game shows the name before every
 * line, so the label would be read twice. dropped is the label as it was written, for the result to name.
 */
export function withoutOwnName(text: string, botName: string): { text: string; dropped?: string } {
  const name = botName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const label = new RegExp(`^\\s*[*_\\[<(]*${name}[*_\\]>)]*\\s*[:：]\\s*[*_]*\\s*`, 'i').exec(text)?.[0]
  if (label === undefined || label.length >= text.trimEnd().length) return { text }
  return { text: text.slice(label.length), dropped: label.trim() }
}

const ownNameNote = (dropped: string | undefined): string => (dropped === undefined ? '' : ` The "${dropped}" it began with was left out: the game shows your name before each line.`)

/** How many players one say can listen for. */
export const LISTEN_MAX_PLAYERS = 5

const SAY_LISTEN =
  'Players whose reply you are waiting for: their next chat lines wake you without your name, for one reply or until the wait your owner set runs out.'
export const WHISPER_LISTEN = "true: also listen for this player's reply in public chat, as say's listen does."

/**
 * The sentence a say or whisper with listen ends on: what the talk line is listening for now (agent.ts keeps the
 * listens and writes the sentence). Names that can't be player names are left out and named.
 */
function listenNote(ctx: ToolContext, players: readonly string[]): string {
  const names = [...new Set(players.map((p) => p.trim()).filter((p) => p.length > 0))]
  if (names.length === 0) return ''
  const bad = names.filter((p) => !PLAYER_NAME_RE.test(p))
  const good = names.filter((p) => PLAYER_NAME_RE.test(p))
  const notes = [
    ...(good.length > 0 ? [ctx.listen ? ctx.listen.listenTo(good) : 'Not listening for a reply: this line does not take chat.'] : []),
    ...(bad.length > 0 ? [`Not listening for ${bad.map((p) => `"${p}"`).join(', ')}: not a valid player name.`] : []),
  ]
  return ` ${notes.join(' ')}`
}

/**
 * The talk line speaks in public chat: everyone on the server sees it. Text it writes without calling a tool is only
 * for the owner on the panel, and nobody in the game sees it.
 * How it is split into lines, whether it is cut and whether lines are lost is up to the body; its answer says so and
 * goes truthfully into the result.
 */
export const say: Tool = {
  name: 'say',
  description: `Say something in public chat: everyone on the server sees it, under your name. A chat line holds at most ${SAY_LINE_CHARS} characters: longer text goes out as several lines, about one a second, at most ${SAY_MAX_CHARS} characters at a time. Markdown marks are removed.`,
  inputSchema: obj({ text: must(str('What to say.')), listen: arr(SAY_LISTEN, str('Exact player name.'), { max: LISTEN_MAX_PLAYERS }) }),
  async run(ctx, input: { text: string; listen?: string[] }) {
    const own = withoutOwnName(input.text, ctx.botName)
    const spoken = await speakInChat(ctx.bridge, ctx.botName, own.text)
    if (spoken.outcome === 'empty') return fail('Nothing was said: the text is empty once markdown marks are removed.')
    if (spoken.outcome === 'unsent') {
      return fail(`Nothing was said: its ${spoken.droppedLines} line(s) could not be queued, because too many chat lines of yours are still waiting to go out. Say it again in a few seconds.`)
    }
    const said = spoken.text.slice(0, Math.max(0, spoken.text.length - spoken.cutChars))
    const odd = spoken.cutChars > 0 || spoken.droppedLines > 0
    const note = spokenTrouble(spoken)
    ctx.hooks.spoke?.({
      kind: 'say',
      text: said,
      ...(odd ? { sent: { ...(spoken.lines !== undefined ? { lines: spoken.lines } : {}), ...(spoken.cutChars > 0 ? { cutChars: spoken.cutChars } : {}), ...(spoken.droppedLines > 0 ? { droppedLines: spoken.droppedLines } : {}) } } : {}),
      ...(note !== undefined ? { note } : {}),
    })
    return [
      spoken.lines !== undefined && spoken.lines > 1 ? `Said in public chat, as ${spoken.lines} lines of at most ${SAY_LINE_CHARS} characters, going out about one a second.` : 'Said in public chat.',
      ...(spoken.cutChars > 0 ? [`The last ${spoken.cutChars} characters were cut off: one say holds at most ${SAY_MAX_CHARS}. Say the rest in another say.`] : []),
      ...(spoken.droppedLines > 0 ? [`The last ${spoken.droppedLines} line(s) were not sent: too many chat lines of yours were still waiting to go out.`] : []),
    ].join(' ') + ownNameNote(own.dropped) + listenNote(ctx, input.listen ?? [])
  },
}

export const whisper: Tool = {
  name: 'whisper',
  description: `Send a private message to one player (only they see it, under your name). At most ${WHISPER_MAX_CHARS} characters.`,
  inputSchema: obj({ player: must(str('Exact player name.')), message: must(str('What to tell them.')), listen: bool(WHISPER_LISTEN) }),
  async run(ctx, input: { player: string; message: string; listen?: boolean }) {
    if (!PLAYER_NAME_RE.test(input.player)) return fail(`"${input.player}" is not a valid player name`)
    const own = withoutOwnName(input.message, ctx.botName)
    const whole = cleanChatText(own.text, Number.POSITIVE_INFINITY)
    if (whole.length === 0) return fail('message is empty')
    // When too long, send only the beginning and say so in the result (no silent cutting)
    const text = whole.slice(0, WHISPER_MAX_CHARS)
    const output: string[] = []
    const prefix = COMMANDS.whisper(input.player, '')
    ctx.hooks.commandStart?.()
    try {
      for (const part of splitChatText(text, { limit: COMMAND_MAX_CHARS, prefix })) {
        const res = await ctx.bridge.botCommand(ctx.botName, COMMANDS.whisper(input.player, part))
        output.push(...(res.output ?? []))
      }
    } finally {
      ctx.hooks.commandEnd?.()
    }
    // Echoes seen in practice: "You whisper to <player>: <text>" when delivered, "That player cannot be found" when
    // they are offline.
    const reply = output.join(' | ')
    if (WHISPER_FAILED_RE.test(reply)) return fail(`${input.player} did not get it. The server replied: ${reply}`)
    ctx.hooks.spoke?.({ kind: 'whisper', to: input.player, text })
    const unusual = output.filter((line) => !WHISPER_ECHO_RE.test(line))
    const cut = whole.length > text.length ? ` Only the first ${text.length} of ${whole.length} characters were sent: a whisper holds at most ${WHISPER_MAX_CHARS}. Send the rest in another whisper.` : ''
    return `${unusual.length > 0 ? `Whisper sent. The server replied: ${unusual.join(' | ')}` : 'Whisper sent.'}${cut}${ownNameNote(own.dropped)}${input.listen === true ? listenNote(ctx, [input.player]) : ''}`
  },
}
