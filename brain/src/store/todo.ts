// To-do list: when the owner asks for several things at once, "what is still to be done" is recorded here and not
// only in the conversation history.
// Both lines can see and change it (the todo tool), and so can the owner on the panel. It has a file of its own
// (todo.json), survives restarts, and has nothing to do with history compaction.
//
// Each item has: a number, its text, a state (not done / waiting for someone / done), who wrote it (talk line / work
// line / owner), when, and an optional note.
// Items waiting for someone say whom and what they are waiting for. Only the most recent TODO_DONE_KEPT done items
// are kept and earlier ones are cleared (the result of the change lists truthfully which ones).
//
// The changes in one edit are made either all or not at all: if anything is wrong (a number that isn't on the list,
// marked as waiting for someone without saying what for, …) the whole edit is refused, saying exactly what.

import path from 'node:path'
import { readJson, writeJsonAtomic } from './files.ts'
import { isRecord } from '../util.ts'

export type TodoState = 'open' | 'waiting' | 'done'
/** Who wrote it: talk line, work line, owner (panel). */
export type TodoBy = 'talk' | 'work' | 'owner'

export interface TodoItem {
  id: number
  text: string
  state: TodoState
  /** Whom and what it is waiting for (only while waiting for someone). */
  waitingFor?: string
  /** A note. */
  note?: string
  /** Who wrote it down and when (epoch ms). */
  by: TodoBy
  at: number
  /** Who changed it most recently and when (absent when unchanged since it was written). */
  changedBy?: TodoBy
  changedAt?: number
  /** When it was marked done. */
  doneAt?: number
}

/**
 * Changes an item: whatever is given is changed. state open means "not done" (reopens one that is done or waiting for
 * someone); remove deletes it.
 */
export interface TodoChange {
  id: number
  text?: string
  /** An empty string removes the note. */
  note?: string
  state?: TodoState
  /** Whom and what it is waiting for. Given without state, it marks the item as waiting for someone. */
  waitingFor?: string
  remove?: boolean
}

export interface TodoEdit {
  add?: { text: string; note?: string }[]
  change?: TodoChange[]
}

export interface TodoApplied {
  /** The whole list after the change. */
  items: TodoItem[]
  added: number[]
  changed: number[]
  removed: number[]
  /** When there were more than TODO_DONE_KEPT done items: the ones that were cleared (those done earliest). */
  cleared: number[]
}

/** At most this many unfinished items (not done + waiting for someone). */
export const TODO_OPEN_MAX = 100
/** How many of the most recent done items are kept. */
export const TODO_DONE_KEPT = 20
export const TODO_TEXT_MAX_CHARS = 500
export const TODO_NOTE_MAX_CHARS = 300
export const TODO_WAITING_MAX_CHARS = 200

/** The change is wrong: problems are the sentences for the model and the panel (English). */
export class TodoRefused extends Error {
  readonly problems: string[]
  constructor(problems: string[]) {
    super(problems.join(' '))
    this.problems = problems
  }
}

const BY: readonly TodoBy[] = ['talk', 'work', 'owner']
const STATES: readonly TodoState[] = ['open', 'waiting', 'done']

function parse(raw: unknown): TodoItem | undefined {
  if (!isRecord(raw) || typeof raw.id !== 'number' || typeof raw.text !== 'string' || !STATES.includes(raw.state as TodoState)) return undefined
  const by = BY.includes(raw.by as TodoBy) ? (raw.by as TodoBy) : 'owner'
  const state = raw.state as TodoState
  return {
    id: raw.id,
    text: raw.text,
    state,
    ...(state === 'waiting' && typeof raw.waitingFor === 'string' ? { waitingFor: raw.waitingFor } : {}),
    ...(typeof raw.note === 'string' && raw.note ? { note: raw.note } : {}),
    by,
    at: typeof raw.at === 'number' ? raw.at : 0,
    ...(BY.includes(raw.changedBy as TodoBy) ? { changedBy: raw.changedBy as TodoBy } : {}),
    ...(typeof raw.changedAt === 'number' ? { changedAt: raw.changedAt } : {}),
    ...(state === 'done' && typeof raw.doneAt === 'number' ? { doneAt: raw.doneAt } : {}),
  }
}

/** Collapses to one line and trims whitespace at both ends. */
const oneLine = (text: string): string => text.replace(/\s*\n\s*/g, ' ').trim()

export class TodoStore {
  private readonly file: string
  private items: TodoItem[] = []
  private nextId = 1
  /** How many times it was changed (not saved): shows whether the list has changed. */
  private rev = 0
  private readonly listeners: (() => void)[] = []

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'todo.json')
    const raw = readJson(this.file)
    if (isRecord(raw) && Array.isArray(raw.items)) {
      for (const r of raw.items) {
        const item = parse(r)
        if (item && !this.items.some((i) => i.id === item.id)) this.items.push(item)
      }
      this.items.sort((a, b) => a.id - b.id)
    }
    const top = this.items.reduce((max, i) => Math.max(max, i.id), 0)
    this.nextId = Math.max(top + 1, isRecord(raw) && typeof raw.nextId === 'number' ? raw.nextId : 1)
  }

  /** The whole list, by number. */
  list(): TodoItem[] {
    return this.items.map((i) => ({ ...i }))
  }

  revision(): number {
    return this.rev
  }

  /** Called whenever the list changes (whoever changed it: either line or the panel). */
  onChange(fn: () => void): void {
    this.listeners.push(fn)
  }

  /** Adds and changes items. If anything is wrong nothing is done and TodoRefused is thrown. */
  apply(edit: TodoEdit, by: TodoBy, now: number): TodoApplied {
    const problems: string[] = []
    const adds = (edit.add ?? []).map((a) => ({ text: oneLine(a.text ?? ''), note: oneLine(a.note ?? '') }))
    adds.forEach((a, i) => {
      if (a.text.length === 0) problems.push(`add[${i}]: the text is empty.`)
      else if (a.text.length > TODO_TEXT_MAX_CHARS) problems.push(`add[${i}]: the text is ${a.text.length} characters (at most ${TODO_TEXT_MAX_CHARS}).`)
      if (a.note.length > TODO_NOTE_MAX_CHARS) problems.push(`add[${i}]: the note is ${a.note.length} characters (at most ${TODO_NOTE_MAX_CHARS}).`)
    })
    const next = this.items.map((i) => ({ ...i }))
    const seen = new Set<number>()
    const changed: number[] = []
    const removed: number[] = []
    for (const c of edit.change ?? []) {
      const at = `#${c.id}`
      if (seen.has(c.id)) {
        problems.push(`${at} is changed twice in one call: put everything for it in one change.`)
        continue
      }
      seen.add(c.id)
      const index = next.findIndex((i) => i.id === c.id)
      if (index < 0) {
        problems.push(`${at} is not on the list.`)
        continue
      }
      if (c.remove === true) {
        removed.push(c.id)
        continue
      }
      const item = next[index]!
      const text = c.text !== undefined ? oneLine(c.text) : undefined
      const note = c.note !== undefined ? oneLine(c.note) : undefined
      const waitingFor = c.waitingFor !== undefined ? oneLine(c.waitingFor) : undefined
      const state = c.state ?? (waitingFor !== undefined ? 'waiting' : undefined)
      if (text !== undefined && text.length === 0) problems.push(`${at}: the text is empty.`)
      if (text !== undefined && text.length > TODO_TEXT_MAX_CHARS) problems.push(`${at}: the text is ${text.length} characters (at most ${TODO_TEXT_MAX_CHARS}).`)
      if (note !== undefined && note.length > TODO_NOTE_MAX_CHARS) problems.push(`${at}: the note is ${note.length} characters (at most ${TODO_NOTE_MAX_CHARS}).`)
      if (waitingFor !== undefined && state !== 'waiting') problems.push(`${at}: waitingFor goes with state "waiting" (it was given with state "${state}").`)
      if (waitingFor !== undefined && waitingFor.length > TODO_WAITING_MAX_CHARS) problems.push(`${at}: waitingFor is ${waitingFor.length} characters (at most ${TODO_WAITING_MAX_CHARS}).`)
      if (state === 'waiting' && (waitingFor ?? (item.state === 'waiting' ? item.waitingFor : undefined) ?? '').length === 0) problems.push(`${at}: "waiting" needs waitingFor: who or what it waits for.`)
      if (text === undefined && note === undefined && state === undefined) problems.push(`${at}: nothing to change (give text, note, state, waitingFor, or remove).`)
      const updated: TodoItem = { ...item }
      if (text !== undefined) updated.text = text
      if (note !== undefined) {
        if (note.length > 0) updated.note = note
        else delete updated.note
      }
      if (state !== undefined && state !== item.state) {
        updated.state = state
        if (state === 'done') updated.doneAt = now
        else delete updated.doneAt
      }
      if (updated.state === 'waiting') updated.waitingFor = waitingFor ?? item.waitingFor ?? ''
      else delete updated.waitingFor
      updated.changedBy = by
      updated.changedAt = now
      next[index] = updated
      changed.push(c.id)
    }
    const left = next.filter((i) => !removed.includes(i.id))
    const stillOpen = left.filter((i) => i.state !== 'done').length + adds.length
    if (stillOpen > TODO_OPEN_MAX) problems.push(`The list would have ${stillOpen} items not done; it holds at most ${TODO_OPEN_MAX}: mark some done or remove some first.`)
    if (problems.length > 0) throw new TodoRefused(problems)

    const added: number[] = []
    for (const a of adds) {
      const id = this.nextId++
      added.push(id)
      left.push({ id, text: a.text, state: 'open', ...(a.note ? { note: a.note } : {}), by, at: now })
    }
    // Only the most recent TODO_DONE_KEPT done items are kept
    const done = left.filter((i) => i.state === 'done').sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0) || b.id - a.id)
    const cleared = done.slice(TODO_DONE_KEPT).map((i) => i.id)
    this.items = left.filter((i) => !cleared.includes(i.id)).sort((a, b) => a.id - b.id)
    if (added.length + changed.length + removed.length + cleared.length > 0) {
      this.rev++
      this.save()
      for (const fn of this.listeners) fn()
    }
    return { items: this.list(), added, changed, removed, cleared: cleared.sort((a, b) => a - b) }
  }

  private save(): void {
    writeJsonAtomic(this.file, { version: 1, nextId: this.nextId, items: this.items })
  }
}
