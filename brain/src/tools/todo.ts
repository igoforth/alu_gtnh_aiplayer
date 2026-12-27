// The side of the to-do list (store/todo.ts) that the model sees: the todo tool (both lines have it), and the lines
// in each turn's "Current state".
// It only states what is on the list and what was changed; whether to do something and in which order is the model's
// decision.

import { TODO_DONE_KEPT, TodoRefused } from '../store/todo.ts'
import type { TodoApplied, TodoBy, TodoEdit, TodoItem } from '../store/todo.ts'
import { joined } from './parts.ts'
import { arr, bool, int, must, obj, str } from './schema.ts'
import { fail } from './types.ts'
import type { Tool } from './types.ts'
import { clockText, sameDate, wallTime } from '../time-zone.ts'
import { errorText } from '../util.ts'

export interface TodoAccess {
  list(): TodoItem[]
  /** If anything is wrong nothing is done and TodoRefused is thrown. */
  apply(edit: TodoEdit, by: TodoBy, now: number): TodoApplied
}

const WHO: Record<TodoBy, string> = { talk: 'the talk line', work: 'the work line', owner: 'your owner' }

/** Today's as hour and minute, other days with month and day. */
function when(t: number, now: number): string {
  const clock = clockText(t, false)
  if (sameDate(t, now)) return clock
  const d = wallTime(t)
  return `${d.month}-${d.day} ${clock}`
}

/** An item as one line: number, state, text, who wrote it and when, note. */
export function todoLine(i: TodoItem, now: number): string {
  const note = i.note ? ` — note: ${i.note}` : ''
  if (i.state === 'done') return `- #${i.id} done ${when(i.doneAt ?? i.changedAt ?? i.at, now)}: ${i.text}${note}`
  const state = i.state === 'waiting' ? `waiting for ${i.waitingFor ?? '?'}` : 'not done'
  return `- #${i.id} ${state}: ${i.text} (${WHO[i.by]}, ${when(i.at, now)})${note}`
}

const countsText = (items: readonly TodoItem[]): string => {
  const how = (state: TodoItem['state']): number => items.filter((i) => i.state === state).length
  return `${how('open')} not done, ${how('waiting')} waiting, ${how('done')} done${doneKept(how('done'))}`
}

/** Said after the done count once it reaches what the list keeps: the number is then a limit, not a tally. */
const doneKept = (done: number): string => (done >= TODO_DONE_KEPT ? ` (only the latest ${TODO_DONE_KEPT} are kept)` : '')

/** Done items by when they were done (most recent first). */
const doneLatest = (items: readonly TodoItem[]): TodoItem[] =>
  items.filter((i) => i.state === 'done').sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0) || b.id - a.id)

/** How many of the most recently done items each turn's "Current state" lists. */
export const TODO_DONE_IN_STATE = 3

/**
 * The list in "Current state": everything not done or waiting for someone, plus the few most recently done. Nothing
 * is written when the list is empty.
 */
export function todoStateText(items: readonly TodoItem[], now: number): string {
  if (items.length === 0) return ''
  const line = (i: TodoItem): string => todoLine(i, now)
  const done = doneLatest(items).slice(0, TODO_DONE_IN_STATE).map(line)
  return joined(
    '\n',
    `Todo list (todo): ${countsText(items)}`,
    items.filter((i) => i.state !== 'done').map(line),
    done.length > 0 && 'Latest done:',
    done,
  )
}

/**
 * The lines written in the state once this conversation has already been given the whole list: which items there are
 * in each state, which changed (changed) and which are gone (gone) since it last saw them.
 */
export function todoChangesText(items: readonly TodoItem[], changed: readonly TodoItem[], gone: readonly number[], now: number): string {
  if (items.length === 0 && gone.length === 0) return ''
  const of = (state: TodoItem['state']): string => {
    const list = items.filter((i) => i.state === state)
    if (state === 'done') return `${list.length}${doneKept(list.length)}`
    return list.length > 0 ? `${list.length} (${ids(list.map((i) => i.id))})` : String(list.length)
  }
  return joined(
    '\n',
    `Todo list (todo): not done ${of('open')}, waiting ${of('waiting')}, done ${of('done')}`,
    changed.length === 0 && gone.length === 0 && 'Unchanged since it was last shown to you; todo without input shows all of it.',
    changed.length > 0 && 'New or changed since it was last shown to you:',
    changed.map((i) => todoLine(i, now)),
    gone.length > 0 && `No longer on it: ${ids(gone)}`,
  )
}

/** The whole list (the tool's result when called without input). */
export function todoListText(items: readonly TodoItem[], now: number): string {
  if (items.length === 0) return 'The todo list is empty.'
  const line = (i: TodoItem): string => todoLine(i, now)
  const done = doneLatest(items).map(line)
  return joined('\n', `Todo list: ${countsText(items)}.`, items.filter((i) => i.state !== 'done').map(line), done.length > 0 && 'Done (latest first):', done)
}

const ids = (list: readonly number[]): string => list.map((id) => `#${id}`).join(', ')

/** What was changed this time, in one sentence. */
function changedText(res: TodoApplied, before: readonly TodoItem[]): string {
  const parts: string[] = []
  if (res.added.length > 0) parts.push(`added ${ids(res.added)}`)
  for (const id of res.changed) {
    const now = res.items.find((i) => i.id === id)
    const was = before.find((i) => i.id === id)
    if (!now) continue
    const what = now.state !== was?.state ? (now.state === 'done' ? 'marked done' : now.state === 'waiting' ? 'marked waiting' : 'reopened') : 'changed'
    parts.push(`#${id} ${what}`)
  }
  if (res.removed.length > 0) parts.push(`removed ${ids(res.removed)}`)
  if (res.cleared.length > 0) parts.push(`cleared ${ids(res.cleared)} (only the latest done ones are kept)`)
  return parts.length > 0 ? `Changed: ${parts.join('; ')}.` : ''
}

interface TodoInput {
  add?: { text: string; note?: string }[]
  change?: { id: number; text?: string; note?: string; state?: 'open' | 'waiting' | 'done'; waitingFor?: string; remove?: boolean }[]
}

// The length isn't written into the schema (which is sent every turn): store/todo.ts refuses what is too long and
// states the limit. A note may be an empty string (removes the note).
const note = { type: 'string' as const }

export const todo: Tool = {
  name: 'todo',
  description:
    'The todo list: both lines and your owner see and change the same one. Without input it returns the list. ' +
    'add: new items (not done). change, by id: text, note ("" removes it), state ("open" = not done, also to reopen; "waiting" with waitingFor = who or what it waits for; "done"), or remove: true. Returns the items that were added or changed.',
  inputSchema: obj({
    add: arr(undefined, obj({ text: must(str()), note })),
    change: arr(undefined, obj({ id: must(int()), text: str(), note, state: str(undefined, { enum: ['open', 'waiting', 'done'] }), waitingFor: str(), remove: bool() })),
  }),
  async run(ctx, input: TodoInput) {
    if (!ctx.todo) return fail('There is no todo list on this brain.')
    const before = ctx.todo.list()
    if ((input.add ?? []).length === 0 && (input.change ?? []).length === 0) {
      return { content: todoListText(before, ctx.now()), data: { items: before, added: [], changed: [], removed: [], cleared: [] } }
    }
    let res: TodoApplied
    try {
      res = ctx.todo.apply(input, ctx.line ?? 'work', ctx.now())
    } catch (e) {
      if (e instanceof TodoRefused) return fail(`Nothing was changed: ${e.problems.join(' ')}`)
      return fail(errorText(e))
    }
    const touched = res.items.filter((i) => res.added.includes(i.id) || res.changed.includes(i.id))
    return { content: joined('\n', changedText(res, before), touched.map((i) => todoLine(i, ctx.now())), `The list now: ${countsText(res.items)}.`), data: res }
  },
}
