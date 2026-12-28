// The tools between the two lines (docs/TALK_WORK.md): the talk line hands jobs to the work line, sees what it is
// doing and makes everything stop; the work line reports to the talk line and asks it questions;
// plus "recent chat", which both lines can use. Only the parameters and the wording are here; the work itself is done
// by agent/lines.ts.

import { clockTime, speakerLine } from '../agent/events.ts'
import type { ChatLine } from '../store/chat-log.ts'
import { PLAYER_NAME_RE } from './commands.ts'
import { bool, int, must, num, obj, str } from './schema.ts'
import { fail } from './types.ts'
import type { Tool, ToolResult } from './types.ts'

export const TELL_MAX_CHARS = 2000
export const REPORT_MAX_CHARS = 2000

const REPORTS_PARAM =
  "'all': every report the work line makes on this job wakes you at once. 'questions' (how a new job starts): only its questions wake you. Left out: no change. The choice lasts until the work line has stopped."

export const tellWorker: Tool = {
  name: 'tell_work_line',
  description:
    'Hand the work line a job or a message: one more requirement, the answer to its question, a change of plan. It returns at once: an idle work line starts right away, a busy one sees it at its next step. What the people who woke you this turn said is attached as it was said, with where they stood: write what you want done and what you decided.',
  inputSchema: obj({
    text: must(str('What the work line should do or know.', { maxLength: TELL_MAX_CHARS })),
    reports: str(REPORTS_PARAM, { enum: ['all', 'questions'] }),
  }),
  async run(ctx, i: { text: string; reports?: 'all' | 'questions' }) {
    if (!ctx.worker) return fail('There is no work line on this brain.')
    const text = i.text.trim()
    if (text.length === 0) return fail('text is empty')
    return ctx.worker.tell(text, i.reports)
  },
}

export const tellWorkerOldName: Tool = { ...tellWorker, name: 'tell_worker' }

export const workerStatus: Tool = {
  name: 'work_line_status',
  description:
    'What the work line is doing now: its turn and last steps, the task the body is on and the queue, its routine, its last report, whether it is waiting for your answer.',
  inputSchema: obj({ detail: bool('true: also the results of its last steps and the log of its routine.') }),
  async run(ctx, i: { detail?: boolean }) {
    if (!ctx.worker) return fail('There is no work line on this brain.')
    return ctx.worker.status(i.detail === true)
  },
}

export const workerStatusOldName: Tool = { ...workerStatus, name: 'worker_status' }

export const stopWork: Tool = {
  name: 'stop_work',
  description:
    'Stop everything the body is doing: its tasks and routine are canceled, the work line is interrupted mid-step, and what it had not handled yet is set aside. The work line is told that it was stopped and why, and waits. tell_work_line changes its direction without stopping the body.',
  inputSchema: obj({ reason: str('Why (one sentence, for the work line).', { maxLength: 300 }) }),
  async run(ctx, i: { reason?: string }) {
    if (!ctx.worker) return fail('There is no work line on this brain.')
    return ctx.worker.stop((i.reason ?? '').trim())
  },
}

export const report: Tool = {
  name: 'report',
  description:
    'Send the talk line a note now, without ending your turn: progress, a finding. Whether a plain note wakes it is the talk line\'s choice for this job (the message that gave you the job and this tool\'s result say which). question: true always wakes it, and the answer comes back as a message from the talk line. Routines and programs can call it too; from a routine, to: "work" wakes your own work line while keeping running.',
  inputSchema: obj({
    text: must(str('What to tell it. It does not see your tool calls or their results: put in the names, numbers and places it needs.', { maxLength: REPORT_MAX_CHARS })),
    question: bool('true: a question you are waiting for the answer to.'),
    to: str("'talk' (default): send to the talk line. 'work' (inside a routine only): wake your own work line while keeping running.", { enum: ['talk', 'work'] }),
  }),
  async run(ctx, i: { text: string; question?: boolean; to?: 'talk' | 'work' }) {
    const text = i.text.trim()
    if (text.length === 0) return fail('text is empty')
    if (i.to === 'work') {
      if (!ctx.routine) return fail('to: "work" is for a running routine to wake its own work line; you are the work line.')
      if (i.question === true) return fail('question is for asking the talk line; to: "work" already wakes your work line.')
      if (!ctx.talk?.toWork) return fail('There is no work line on this brain.')
      return ctx.talk.toWork(text, ctx.routine)
    }
    if (!ctx.talk) return fail('There is no talk line on this brain.')
    return ctx.talk.report(text, i.question === true, ctx.routine)
  },
}

const RECENT_CHAT_DEFAULT = 30
const RECENT_CHAT_MAX = 100

const SAID_HOW: Record<ChatLine['kind'], (l: ChatLine) => string> = {
  chat: (l) => `${l.who}:`,
  whisper: (l) => `${l.who} (whisper to you):`,
  panel: () => 'your owner (direct):',
  said: () => 'you said:',
  whispered: (l) => `you whispered to ${l.to ?? '?'}:`,
  replied: () => 'you replied to your owner:',
}

/**
 * A chat log entry as one or two lines: time, who, the original words; for what others said, with where they stood
 * and what they pointed at.
 */
export function chatLineText(l: ChatLine): string {
  const view = l.speaker ? `\n    (${speakerLine(l.who, l.speaker)})` : ''
  return `[${clockTime(l.time)}] ${SAID_HOW[l.kind](l)} ${l.text}${view}`
}

/**
 * Recent chat, read-only. A library function: it takes no room in the list and is called from programs; the model
 * calling this name directly runs it too.
 * A job given to the work line comes with the original words of that moment, but for earlier sentences (the owner
 * first said which one they were pointing at, and only later "yes, that one") it has to look here itself.
 */
export const recentChat: Tool = {
  name: 'recent_chat',
  description:
    'The latest chat lines, oldest first: public chat, whispers to you, what your owner messaged you directly, what you said in the game, and what the talk line wrote back (seen only by your owner). Each line of another player carries where they stood when they said it.',
  brief: '{minutes?, limit?, player?}: chat as said, where each speaker stood and pointed -> lines[{time, kind, who, text, speaker}]',
  inputSchema: obj({
    minutes: num('Only lines from the last so many minutes (default: any age the log still holds).', { min: 0.1, max: 100_000 }),
    limit: int(`At most this many lines, the latest ones (default ${RECENT_CHAT_DEFAULT}).`, { min: 1, max: RECENT_CHAT_MAX }),
    player: str('Only lines said by this player.'),
  }),
  async run(ctx, i: { minutes?: number; limit?: number; player?: string }): Promise<ToolResult> {
    if (!ctx.chatLog) return fail('This brain keeps no chat log.')
    if (i.player !== undefined && !PLAYER_NAME_RE.test(i.player)) return fail(`"${i.player}" is not a valid player name`)
    const limit = i.limit ?? RECENT_CHAT_DEFAULT
    const res = ctx.chatLog.recent({ limit, ...(i.minutes !== undefined ? { since: ctx.now() - i.minutes * 60_000 } : {}), ...(i.player !== undefined ? { player: i.player } : {}) })
    const scope = `${i.player !== undefined ? ` by ${i.player}` : ''}${i.minutes !== undefined ? ` in the last ${i.minutes} minute(s)` : ''}`
    const data = { lines: res.lines, matched: res.matched }
    if (res.lines.length === 0) return { content: `No chat lines${scope}. The log holds the latest ${res.kept} line(s) of all chat.`, data }
    const head =
      res.matched > res.lines.length
        ? `The latest ${res.lines.length} of ${res.matched} chat line(s)${scope}, oldest first (the earlier ${res.matched - res.lines.length} are not shown: ask with a larger limit, up to ${RECENT_CHAT_MAX}, or with player):`
        : `${res.lines.length} chat line(s)${scope}, oldest first:`
    return { content: [head, ...res.lines.map(chatLineText)].join('\n'), data }
  },
}
