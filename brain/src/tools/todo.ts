// The side of the to-do list (store/todo.ts) that the model sees: the todo tool (both lines have it), and the lines
// in each turn's "Current state".
// It only states what is on the list and what was changed; whether to do something and in which order is the model's
// decision.

import { TodoRefused } from '../store/todo.ts'
import type { TodoApplied, TodoBy, TodoEdit, TodoItem } from '../store/todo.ts'
import { arr, bool, int, obj, str } from './schema.ts'
import { fail } from './types.ts'
import type { Tool } from './types.ts'
import { errorText } from '../util.ts'

export interface TodoAccess {
  list(): TodoItem[]
  /** If anything is wrong nothing is done and TodoRefused is thrown. */
  apply(edit: TodoEdit, by: TodoBy, now: number): TodoApplied
}

const WHO: Record<TodoBy, string> = { talk: 'the talk line', work: 'the work line', owner: 'your owner on the panel' }

/** Today's as hour and minute, other days with month and day. */
function when(t: number, now: number): string {
  const d = new Date(t)
  const today = new Date(now)
  const pad = (x: number) => String(x).padStart(2, '0')
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate()
  return sameDay ? clock : `${d.getMonth() + 1}-${d.getDate()} ${clock}`
}

/** An item as one line: number, state, text, who wrote it and when, note. */
export function todoLine(i: TodoItem, now: number): string {
  const note = i.note ? ` — note: ${i.note}` : ''
  if (i.state === 'done') return `- #${i.id} done ${when(i.doneAt ?? i.changedAt ?? i.at, now)}: ${i.text}${note}`
  const state = i.state === 'waiting' ? `waiting for ${i.waitingFor ?? '?'}` : 'not done'
  return `- #${i.id} ${state}: ${i.text} (${WHO[i.by]}, ${when(i.at, now)})${note}`
}

const counts = (items: readonly TodoItem[]) => ({
  open: items.filter((i) => i.state === 'open').length,
  waiting: items.filter((i) => i.state === 'waiting').length,
  done: items.filter((i) => i.state === 'done').length,
})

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
  const c = counts(items)
  const notDone = items.filter((i) => i.state !== 'done')
  const done = doneLatest(items).slice(0, TODO_DONE_IN_STATE)
  const lines = [`To-do list (todo; the same list for both lines and your owner): ${c.open} not done, ${c.waiting} waiting, ${c.done} done`]
  for (const i of notDone) lines.push(todoLine(i, now))
  if (done.length > 0) lines.push(`Latest done:`, ...done.map((i) => todoLine(i, now)))
  return lines.join('\n')
}

/**
 * The lines written in the state once this conversation has already been given the whole list: which items there are
 * in each state, which changed (changed) and which are gone (gone) since it last saw them.
 */
export function todoChangesText(items: readonly TodoItem[], changed: readonly TodoItem[], gone: readonly number[], now: number): string {
  if (items.length === 0 && gone.length === 0) return ''
  const of = (state: TodoItem['state']): string => {
    const list = items.filter((i) => i.state === state)
    return state !== 'done' && list.length > 0 ? `${list.length} (${ids(list.map((i) => i.id))})` : String(list.length)
  }
  const lines = [`To-do list (todo; the same list for both lines and your owner): not done ${of('open')}, waiting ${of('waiting')}, done ${of('done')}`]
  if (changed.length === 0 && gone.length === 0) lines.push('Nothing on it changed since it was last shown to you in this conversation; todo without input shows all of it.')
  if (changed.length > 0) lines.push('New or changed since it was last shown to you in this conversation (todo without input shows all of it):', ...changed.map((i) => todoLine(i, now)))
  if (gone.length > 0) lines.push(`No longer on it: ${ids(gone)}`)
  return lines.join('\n')
}

/** The whole list (the tool's result when called without input). */
export function todoListText(items: readonly TodoItem[], now: number): string {
  if (items.length === 0) return 'The to-do list is empty.'
  const c = counts(items)
  const lines = [`To-do list: ${c.open} not done, ${c.waiting} waiting, ${c.done} done.`]
  for (const i of items) if (i.state !== 'done') lines.push(todoLine(i, now))
  const done = doneLatest(items)
  if (done.length > 0) lines.push('Done (latest first):', ...done.map((i) => todoLine(i, now)))
  return lines.join('\n')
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
    'The to-do list, kept apart from your history: both lines and your owner (on the panel) see and change the same one; it outlasts restarts. Without input it returns the list. ' +
    'add: new items (not done). change, by id: text, note ("" removes it), state ("open" = not done, also to reopen; "waiting" with waitingFor = who or what it waits for; "done"), or remove: true. Returns the items that were added or changed.',
  inputSchema: obj({
    add: arr(undefined, obj({ text: str(), note }, ['text'])),
    change: arr(undefined, obj({ id: int(), text: str(), note, state: str(undefined, { enum: ['open', 'waiting', 'done'] }), waitingFor: str(), remove: bool() }, ['id'])),
  }),
  async run(ctx, input: TodoInput) {
    if (!ctx.todo) return fail('There is no to-do list on this brain.')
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
    const c = counts(res.items)
    const touched = res.items.filter((i) => res.added.includes(i.id) || res.changed.includes(i.id))
    const lines = [changedText(res, before), ...touched.map((i) => todoLine(i, ctx.now())), `The list now: ${c.open} not done, ${c.waiting} waiting, ${c.done} done.`]
    return { content: lines.filter(Boolean).join('\n'), data: res }
  },
}
