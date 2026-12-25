import { must, num, obj, str } from './schema.ts'
import { fail } from './types.ts'
import type { Tool } from './types.ts'
import { errorText } from '../util.ts'

export const remember: Tool = {
  name: 'remember',
  description:
    "Save or overwrite a note of your own under a key, for the world you are in. Only you see your notes; all of them are shown to you every turn and share one size limit (a note that would exceed it is refused). They outlast restarts and history compaction.",
  inputSchema: obj({
    key: must(str('Short name of the note, e.g. "job" or "coke-oven".', { maxLength: 64 })),
    text: must(str('The note.', { maxLength: 1000 })),
  }),
  async run(ctx, input: { key: string; text: string }) {
    try {
      ctx.memory.set(input.key, input.text)
    } catch (e) {
      return fail(errorText(e))
    }
    return `Saved note "${input.key.trim()}".`
  },
}

export const forget: Tool = {
  name: 'forget',
  description: 'Delete a note from your memory.',
  inputSchema: obj({ key: must(str('Key of the note to delete.')) }),
  async run(ctx, input: { key: string }) {
    return ctx.memory.delete(input.key) ? `Deleted note "${input.key.trim()}".` : fail(`there is no note with key "${input.key.trim()}"`)
  },
}

export const setReminder: Tool = {
  name: 'set_reminder',
  description:
    'After the given minutes you are woken with the note (it wakes the line that set it); it survives restarts.',
  inputSchema: obj({
    minutes: must(num('How many minutes from now (real time).', { min: 0.1, max: 10080 })),
    note: must(str('What to remind yourself about.', { maxLength: 300 })),
  }),
  async run(ctx, input: { minutes: number; note: string }) {
    try {
      const r = ctx.reminders.add(ctx.now() + Math.round(input.minutes * 60_000), input.note.trim(), ctx.line)
      return `Reminder ${r.id} set for ${input.minutes} minute(s) from now.`
    } catch (e) {
      return fail(errorText(e))
    }
  },
}
