// The tools of a squad (docs/SQUAD.md): the leader gives members jobs, writes to them about a job and cancels it; a member
// reports on the jobs it was given; everyone sees the squad and marks what they are using. A bot that is in no squad has
// none of them. These only check arguments and pass them on: the work is in agent/squad.ts.

import { CODENAME_MAX_CHARS, JOB_TEXT_MAX_CHARS, SquadRefused } from '../store/squad.ts'
import type { SquadRole } from '../store/squad.ts'
import { say } from './chat.ts'
import { bool, int, obj, str } from './schema.ts'
import { fail } from './types.ts'
import type { SquadAccess, Tool, ToolContext, ToolResult } from './types.ts'
import { errorText } from '../util.ts'

/** Runs one change; a refusal comes back as the reason, with nothing changed. */
function change(ctx: ToolContext, fn: (squad: SquadAccess) => string): ToolResult | string {
  if (!ctx.squad) return fail('You are not in a squad.')
  try {
    return fn(ctx.squad)
  } catch (e) {
    if (e instanceof SquadRefused) return fail(`Not done: ${e.message}.`)
    throw e
  }
}

/**
 * What the players around hear of it: the bots pass the work itself to each other out of sight. The tools ask for the line
 * in the same call, so it costs no step of its own. How it sounds is up to the bot's speaking style, not to this text.
 */
const sayAloud = {
  // No least length: an empty line is a choice
  type: 'string' as const,
  description: 'What your body says in public chat as you do this, in your speaking style: one short line, under 100 characters, where a job goes by its codename. Everyone on the server reads it. Empty: say nothing.',
}

/** Makes the change, then says the line. A line that could not be said takes nothing back: the result tells of both. */
async function changeAloud(ctx: ToolContext, line: string, fn: (squad: SquadAccess) => string): Promise<ToolResult | string> {
  const done = change(ctx, fn)
  if (typeof done !== 'string' || line.trim().length === 0) return done
  try {
    const said = await say.run(ctx, { text: line })
    return `${done} ${typeof said === 'string' ? said : said.content}`
  } catch (e) {
    return `${done} The line was not said in chat: ${errorText(e)}.`
  }
}

const jobId = int('The job, by number.', { min: 1 })

export const assignJob: Tool = {
  name: 'assign_job',
  description:
    'Give a member of your squad a job. The member is another player with its own body, memory and context: it sees only the text, not your conversation or what you looked up. It starts at once if it is free; otherwise the job waits its turn with it. ' +
    'Returns at once. Its questions and the result come to you as events and wake you; its progress notes are background.',
  inputSchema: obj(
    {
      to: str('The member, by name.'),
      codename: str('A name for the job, to speak of it in chat without saying what it is. No two open jobs share one.', { maxLength: CODENAME_MAX_CHARS }),
      text: str('What to get done: what and how much, where (coordinates, dimension), what it may use, where the result goes, and how you will know it is done.', { maxLength: JOB_TEXT_MAX_CHARS }),
      say: sayAloud,
    },
    ['to', 'codename', 'text', 'say'],
  ),
  async run(ctx, i: { to: string; codename: string; text: string; say: string }) {
    const text = i.text.trim()
    const codename = i.codename.trim().replace(/\s+/g, ' ')
    if (text.length === 0) return fail('text is empty')
    if (codename.length === 0) return fail('codename is empty')
    return changeAloud(ctx, i.say, (squad) => squad.assign(i.to, codename, text))
  },
}

export const summon: Tool = {
  name: 'summon',
  description:
    'Call a member of your squad into the game, or send it out again with leave: true (that cuts off what its body is doing; its open jobs are kept). Outside the game a member waits without costing anything; a job given to it then starts once it is in. ' +
    'Who is called in is your owner\'s decision: do it when they ask for it, and ask them when you think you need someone. It takes a few seconds; "Current state" shows who is in.',
  inputSchema: obj({ name: str('The member, by name.'), leave: bool(), say: sayAloud }, ['name', 'say']),
  async run(ctx, i: { name: string; leave?: boolean; say: string }) {
    return changeAloud(ctx, i.say, (squad) => squad.summon(i.name, i.leave !== true))
  },
}

export const jobMessage: Tool = {
  name: 'job_message',
  description: 'Write to the member that has an open job: the answer to its question, a change, one more thing it needs to know. It reads this at its next step, or is woken by it.',
  inputSchema: obj({ job: jobId, text: str(undefined, { maxLength: JOB_TEXT_MAX_CHARS }), say: sayAloud }, ['job', 'text', 'say']),
  async run(ctx, i: { job: number; text: string; say: string }) {
    const text = i.text.trim()
    if (text.length === 0) return fail('text is empty')
    return changeAloud(ctx, i.say, (squad) => squad.tell(i.job, text))
  },
}

export const cancelJob: Tool = {
  name: 'cancel_job',
  description:
    'Take back an open job. The member is told, with your reason, and winds down by itself; what it already did stays done. stop: true also cancels every task and the routine of its body at once, whatever they are for.',
  inputSchema: obj({ job: jobId, reason: str('Why (one sentence, for the member).', { maxLength: 500 }), stop: bool(), say: sayAloud }, ['job', 'say']),
  async run(ctx, i: { job: number; reason?: string; stop?: boolean; say: string }) {
    return changeAloud(ctx, i.say, (squad) => squad.cancel(i.job, (i.reason ?? '').trim(), i.stop === true))
  },
}

export const reportJob: Tool = {
  name: 'report_job',
  description:
    'Tell your leader about a job it gave you. progress: a note in passing, which does not wake it; also how you acknowledge an order. question: you need an answer; it comes back as a message about the job, and you can go on with other work meanwhile. ' +
    'done, failed: the job ends, and the leader gets this text as its result. A job stays open, and you keep being reminded of it, until you end it or the leader takes it back.',
  inputSchema: obj(
    {
      job: jobId,
      state: str(undefined, { enum: ['progress', 'question', 'done', 'failed'] }),
      text: str('The leader sees only this: what was done and what was not, with names, amounts and places; for failed, what stopped you and what you tried.', { maxLength: JOB_TEXT_MAX_CHARS }),
      say: sayAloud,
    },
    ['job', 'state', 'text', 'say'],
  ),
  async run(ctx, i: { job: number; state: 'progress' | 'question' | 'done' | 'failed'; text: string; say: string }) {
    const text = i.text.trim()
    if (text.length === 0) return fail('text is empty')
    return changeAloud(ctx, i.say, (squad) => squad.report(i.job, i.state, text))
  },
}

export const squadStatus: Tool = {
  name: 'squad_status',
  description:
    'The squad: who is in it and what each is doing, the open jobs with their full text and the latest word on each, the jobs that ended last, and what is claimed. With job: that one job in full. A short version is in the state you are shown every turn.',
  inputSchema: obj({ job: int(undefined, { min: 1 }) }),
  async run(ctx, i: { job?: number }) {
    return change(ctx, (squad) => squad.status(i.job))
  },
}

export const claim: Tool = {
  name: 'claim',
  description:
    'Mark a machine, a chest, an area or a stock of material as in use by you, so the rest of the squad sees it. It is refused, with who has it, when someone else has claimed the same name. Nothing in the game is locked by it. ' +
    'A claim made for a job is released when the job ends. release: true gives it up.',
  inputSchema: obj(
    {
      what: str('A name everyone would write the same way: the thing and its coordinates, e.g. "bending machine 120,64,-33"; for material, the item and where it is.', { maxLength: 200 }),
      job: int('The job it is for.', { min: 1 }),
      note: str('What for, how much, until when.', { maxLength: 200 }),
      release: bool(),
    },
    ['what'],
  ),
  async run(ctx, i: { what: string; job?: number; note?: string; release?: boolean }) {
    const what = i.what.trim().replace(/\s+/g, ' ')
    if (what.length === 0) return fail('what is empty')
    const note = i.note?.trim()
    return change(ctx, (squad) => (i.release === true ? squad.release(what) : squad.claim(what, { ...(i.job !== undefined ? { job: i.job } : {}), ...(note ? { note } : {}) })))
  },
}

/** The tools a bot gets on top of its line's own. A member's jobs are its work line's: its talk line only looks. */
export function squadTools(role: SquadRole, line: 'talk' | 'work'): readonly Tool[] {
  if (role === 'leader') return [summon, assignJob, jobMessage, cancelJob, squadStatus, claim]
  return line === 'work' ? [reportJob, squadStatus, claim] : [squadStatus]
}
