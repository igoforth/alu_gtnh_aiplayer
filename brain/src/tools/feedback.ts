// Feedback book: an entry the model records itself when something seems wrong (a missing tool, a wrong or unreadable
// tool result, the same thing failing repeatedly, a manual that doesn't match reality,
// something the owner asked for that can't be done). The owner reads the entries on the panel's "Feedback" page.
// Submitting isn't asking for help: it goes on working afterwards.

import { FEEDBACK_CATEGORIES, FEEDBACK_LIMITS } from '../store/feedback.ts'
import type { FeedbackCategory } from '../store/feedback.ts'
import { obj, str } from './schema.ts'
import { ToolFailure } from './types.ts'
import type { Tool } from './types.ts'

export const reportProblem: Tool = {
  name: 'report_problem',
  description:
    'Write a note in the feedback book for the people who maintain you: no tool fits what you want to do, a tool result is wrong or unclear, the same thing keeps failing, a manual does not match what happens, or you are asked for something you cannot do. What you were just doing is attached automatically. It only records the note; nobody answers it.',
  inputSchema: obj(
    {
      title: str('The problem in one sentence.', { maxLength: FEEDBACK_LIMITS.title }),
      category: str('tool_problem: a tool misbehaves, or its result is wrong or unclear. data_or_manual: pack data or a manual is wrong or missing.', { enum: [...FEEDBACK_CATEGORIES] }),
      goal: str('What you were trying to do.', { maxLength: FEEDBACK_LIMITS.goal }),
      problem: str('What happened instead: which tool, what it said, what you expected.', { maxLength: FEEDBACK_LIMITS.problem }),
      wish: str('What would have helped: a tool, a parameter, a clearer result, a manual entry.', { maxLength: FEEDBACK_LIMITS.wish }),
    },
    ['title', 'category', 'goal', 'problem'],
  ),
  async run(ctx, i: { title: string; category: string; goal: string; problem: string; wish?: string }) {
    if (!ctx.feedback) throw new ToolFailure('The feedback book is not set up on this brain. Carry on without it.')
    const res = ctx.feedback.submit({ title: i.title, category: i.category as FeedbackCategory, goal: i.goal, problem: i.problem, ...(i.wish !== undefined ? { wish: i.wish } : {}) })
    if ('full' in res) return 'Not recorded: the feedback book has taken many notes today already. Carry on with what you were doing.'
    if (res.merged) {
      return `Already noted (${res.id}): this is the same problem as an earlier note, which now counts ${res.count} times. No need to report it again. Carry on with what you were doing.`
    }
    return `Noted as ${res.id}. Nobody will answer it: carry on with what you were doing, or tell the player what you could not do.`
  },
}
