// The two lines' use of helpers (agent/helpers.ts): the talk line asks one a question and gets its answer (ask), the
// work line sends one off to think while it goes on (start_helper), and both see what theirs are thinking and stop one.
// Only the parameters and the wording are here; the work itself is done by agent/helpers.ts.

import { arr, bool, must, obj, str } from './schema.ts'
import { fail } from './types.ts'
import type { Tool, ToolContext } from './types.ts'

/**
 * How many helpers can think at the same time (decided by the owner). A fourth can't be sent, and the reply says
 * truthfully which three are thinking.
 */
export const HELPERS_MAX = 3
/** The longest a task given to a helper can be: all its background has to be written into it. */
export const HELPER_TASK_MAX_CHARS = 8000
const HELPER_ID_RE = /^h\d+$/

/** The longest a question put to ask can be: the helper knows nothing of the conversation, so it carries its background. */
export const ASK_MAX_CHARS = 4000

/** How many manuals a helper can be given with its task. */
export const HELPER_MANUALS_MAX = 4

const manualsField = () => arr('Manuals it starts with, by name: their text is given to it with the task, so it need not read them.', str(undefined, { maxLength: 60 }), { max: HELPER_MANUALS_MAX })

/** The manuals named for a helper, each once, by the name it is listed under; or the text saying which is not one. */
function namedManuals(ctx: ToolContext, names: readonly string[] | undefined): { names: string[] } | { error: string } {
  const found: string[] = []
  for (const given of names ?? []) {
    const manual = ctx.manuals.get(given)
    if (!manual) return { error: `There is no manual named "${given.trim()}". The manuals are: ${ctx.manuals.list().map((m) => m.name).join(', ') || '(none)'}.` }
    if (!found.includes(manual.name)) found.push(manual.name)
  }
  return { names: found }
}

export const ask: Tool = {
  name: 'ask',
  description:
    'Put a question to a helper and get its answer, for what your other tools do not answer. ' +
    "The helper has not seen this conversation: write the question so it stands alone, with the names, places and numbers it turns on, and say what form you want the answer in. " +
    'If the helper is not finished in time, or something arrives for you while you wait, the result gives its id; it carries on, and its answer reaches you as an event (helper_status shows or stops it).',
  inputSchema: obj({ question: must(str('What you want to know or have worked out, with its background.', { maxLength: ASK_MAX_CHARS })), manuals: manualsField() }),
  async run(ctx, i: { question: string; manuals?: string[] }) {
    if (!ctx.helpers) return fail('Helpers are not set up on this brain.')
    const question = i.question.trim()
    if (question.length === 0) return fail('question is empty')
    const manuals = namedManuals(ctx, i.manuals)
    if ('error' in manuals) return fail(manuals.error)
    return ctx.helpers.ask(question, ctx.signal, manuals.names, ctx.arrival?.())
  },
}

export const startHelper: Tool = {
  name: 'start_helper',
  description:
    'Send a helper to think one thing through while you go on with the body: look things up, work something out, or design a building as a draft. ' +
    "It has nothing of your job or history: the task carries the background it needs. " +
    `Returns at once with its id. When it ends, the last thing it wrote comes to you whole, as an event that wakes you. At most ${HELPERS_MAX} think at once.`,
  inputSchema: obj({ task: must(str('What to think through, with its background.', { maxLength: HELPER_TASK_MAX_CHARS })), manuals: manualsField() }),
  async run(ctx, i: { task: string; manuals?: string[] }) {
    if (!ctx.helpers) return fail('Helpers are not set up on this brain.')
    const task = i.task.trim()
    if (task.length === 0) return fail('task is empty')
    const manuals = namedManuals(ctx, i.manuals)
    if ('error' in manuals) return fail(manuals.error)
    return ctx.helpers.start(task, manuals.names)
  },
}

export const helperStatus: Tool = {
  name: 'helper_status',
  description: 'Your helpers thinking now and the last ones that ended. id: that one in full (its steps so far, or what it handed back). stop: true with id stops it; what it has so far comes to you as when it ends.',
  inputSchema: obj({ id: str('Like "h3".', { maxLength: 12 }), stop: bool('Stop that helper.') }),
  async run(ctx, i: { id?: string; stop?: boolean }) {
    if (!ctx.helpers) return fail('Helpers are not set up on this brain.')
    const id = i.id?.trim()
    if (id !== undefined && !HELPER_ID_RE.test(id)) return fail(`"${id}" is not a helper id; they look like h3.`)
    if (i.stop === true && id === undefined) return fail('stop needs the id of the helper to stop.')
    return ctx.helpers.status(id, i.stop === true)
  },
}
