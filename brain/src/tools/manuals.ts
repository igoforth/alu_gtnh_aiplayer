// Manuals: how to do each kind of work. They hold in every world and are shared by the squad; what is about one base
// in one world (where things are, how its parts are arranged) is in the base methods (tools/methods.ts).
// The prompt lists only the manuals' names and "when to read it"; when the model is about to do that kind of thing it
// reads the whole one with read_manual.

import { N_ } from '../i18n/agent.ts'
import { ManualError, SELF_MANUAL_BODY_MAX_CHARS, manualText } from '../store/manuals.ts'
import { answered } from './refusals.ts'
import { obj, str } from './schema.ts'
import { fail } from './types.ts'
import type { Tool } from './types.ts'

export const listManuals: Tool = {
  name: 'list_manuals',
  description:
    'List the manuals: how-to guides for each kind of work, the ones that come with the pack and the ones your owner or you wrote. Gives each name with one line saying when to read it.',
  inputSchema: obj({}),
  async run(ctx) {
    const all = ctx.manuals.list()
    if (all.length === 0) return 'There are no manuals.'
    const lines = all.map((m) => `- ${m.name}${m.self ? ' (written by you)' : m.source === 'user' ? ' (written by your owner)' : ''}: ${m.summary}`)
    return `${all.length} manual(s). Read one with read_manual before you start that kind of work:\n${lines.join('\n')}`
  },
}

export const readManual: Tool = {
  name: 'read_manual',
  description:
    'One manual in full: how a kind of work is done here, which the tool descriptions leave out. Your current status says which manuals are still in this conversation word for word; the others were cut when older history was summarised.',
  inputSchema: obj({ name: str('Name of the manual, as listed.', { maxLength: 60 }) }, ['name']),
  async run(ctx, i: { name: string }) {
    const manual = ctx.manuals.get(i.name)
    if (!manual) {
      const names = ctx.manuals.list().map((m) => m.name)
      return fail(`There is no manual named "${i.name.trim()}". The manuals are: ${names.join(', ') || '(none)'}.`)
    }
    return { content: manualText(manual), keepWhole: true }
  },
}

/**
 * How many times the text gives what looks like a block position: three whole numbers in a row, the middle one a
 * height, or x and z written out. A count for the note that follows a saved manual; nothing is refused over it.
 */
export function blockPositions(text: string): number {
  const triples = text.match(/(?<![\w.-])-?\d{1,7}\s*[,，\s]\s*(?:\d{1,2}|[12]\d{2})\s*[,，\s]\s*-?\d{1,7}(?!\w|\.\d)/g) ?? []
  const named = text.match(/\bx\s*[:=]\s*-?\d+[\s\S]{0,24}?\bz\s*[:=]\s*-?\d+/gi) ?? []
  return triples.length + named.length
}

export const writeManual: Tool = {
  name: 'write_manual',
  description: `Save a manual of your own. A manual is general know-how: how a thing is operated or done, written so that it holds in any world, and shared with the squad. It joins the other manuals (listed with a line saying when to read it, read with read_manual; your owner can see, edit and delete it on the control panel); saving under the name of one of your own manuals replaces it. At most ${SELF_MANUAL_BODY_MAX_CHARS} characters. Before saving, sort what you have: a position or one particular chest, machine or room of this base is a location or setup (set_base_method); a note to yourself about current work is remember; the rest is the manual.`,
  inputSchema: obj(
    {
      name: str(N_('A short name without spaces, e.g. "mold-sources".'), { maxLength: 40 }),
      when: str('One line: when this manual should be read.', { maxLength: 150 }),
      text: str('The manual itself: what to do, step by step, and what your owner said about it.', { maxLength: SELF_MANUAL_BODY_MAX_CHARS }),
    },
    ['name', 'when', 'text'],
  ),
  async run(ctx, i: { name: string; when: string; text: string }) {
    return answered(async () => {
      const saved = ctx.manuals.saveOwn({ name: i.name, summary: i.when, body: i.text })
      const positions = blockPositions(saved.body)
      const note =
        positions > 0
          ? `\nNote: the text has ${positions} set${positions === 1 ? '' : 's'} of block coordinates. A manual is read in every world and a position is true only in this one: where these are places of this base, record each as a location (or within a setup) with set_base_method, refer to it by name in the manual, and save the manual again.`
          : ''
      return `Saved as your manual "${saved.name}" (${saved.body.length} characters). It is in the list of manuals from now on, and your owner can see and edit it on the control panel.${note}`
    }, (e) => (e instanceof ManualError ? fail(e.message) : undefined))
  },
}
