'use client'

// How one todo item is drawn and changed: the Todo page and the "Now" page's block share it.
// An item: its number, text, state (open / waiting on someone / done), note, who wrote it and when; a waiting one says
// what it waits on. Every change goes through POST /api/todo (it counts as the owner's); when one is refused, the
// backend's words are shown under that item, or above the list when the item is gone.

import { type ButtonHTMLAttributes, type ReactNode, useState } from 'react'
import { N_, _, t, useTranslation } from '@/i18n'
import { ApiError } from '@/lib/api'
import { editTodo, refreshTodo, removeTodo } from '@/lib/data'
import { clockShort, dateTime } from '@/lib/format'
import { createStore } from '@/lib/store'
import type { TodoItem } from '@/lib/types'

/** Who wrote an item, or changed it last (keys: show them with t()). */
export const TODO_BY: Readonly<Record<string, string>> = { talk: N_('Talk line'), work: N_('Work line'), owner: N_('You') }

/** How an item is being changed: its text and note, or marking it as waiting on someone. */
export type TodoEditMode = 'edit' | 'wait'

export interface TodoUiState {
  /** The item being changed, and how; null when none is. */
  editing: { id: number; mode: TodoEditMode } | null
  /** Each item's last refusal, in the backend's words (kept while moving between pages, until it changes or is dismissed). */
  errors: ReadonlyMap<number, string>
}

/**
 * Which item is being changed and how, and the refusals: shared by every place that shows todo items. While an item
 * is being changed the Todo page holds the list it shows (a poll does not redraw it under the viewer's hands).
 */
export const todoUi = createStore<TodoUiState>({ editing: null, errors: new Map() })

/** The todo items' shared state in a component. */
export const useTodoUi = (): TodoUiState => todoUi.use()

export function startEditing(id: number, mode: TodoEditMode): void {
  todoUi.set((s) => ({ ...s, editing: { id, mode } }))
}

/** Stops changing whatever item was being changed (leaving the Todo page does this). */
export function stopEditing(): void {
  todoUi.set((s) => (s.editing === null ? s : { ...s, editing: null }))
}

function setError(id: number, message: string): void {
  todoUi.set((s) => ({ ...s, errors: new Map(s.errors).set(id, message) }))
}

export function clearTodoError(id: number): void {
  todoUi.set((s) => {
    if (!s.errors.has(id)) return s
    const errors = new Map(s.errors)
    errors.delete(id)
    return { ...s, errors }
  })
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** Changes one item (or several); a refusal is kept under the item. True when it went through. */
async function change(id: number, edits: Record<string, unknown>[]): Promise<boolean> {
  try {
    await editTodo({ change: edits })
    todoUi.set((s) => {
      const errors = new Map(s.errors)
      errors.delete(id)
      return { editing: s.editing?.id === id ? null : s.editing, errors }
    })
    return true
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return false
    setError(id, messageOf(e))
    // Most likely the list just changed elsewhere (both lines change it too): fetch it again to see it as it is now
    if (e instanceof ApiError && e.status === 400) void refreshTodo()
    return false
  }
}

/** What is typed in the add box and not added yet: it survives polls, and moving between the two pages that have one. */
export const todoDraft = createStore({ text: '', note: '' })

/** A button that runs something and is disabled until it settles; the outcome shows on the item, not in a toast. */
function RunButton({
  run,
  children,
  disabled,
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'type'> & { run: () => Promise<unknown> | undefined; children: ReactNode }) {
  const [busy, setBusy] = useState(false)
  const go = async () => {
    const running = run()
    if (!running) return
    setBusy(true)
    try {
      await running
    } finally {
      setBusy(false)
    }
  }
  return (
    <button type="button" {...rest} disabled={busy || disabled} onClick={() => void go()}>
      {children}
    </button>
  )
}

/** The time of day, with the day when it is not today (the seconds are in the title). */
function shortWhen(ms: number): string {
  const d = new Date(ms)
  const time = clockShort(ms)
  return d.toDateString() === new Date().toDateString()
    ? _('today at {{time}}', { time })
    : _('on {{month}}/{{day}} at {{time}}', { month: d.getMonth() + 1, day: d.getDate(), time })
}

/** Who: the line or you, translated; someone this panel does not know, as the brain wrote it. */
function whoLabel(by: string | undefined): string | undefined {
  const key = by !== undefined && Object.hasOwn(TODO_BY, by) ? TODO_BY[by] : undefined
  return key ? t(key) : by
}

/** Who wrote it and when; then who changed it and when, or, for a done one, when it was checked off. */
function MetaLine({ item }: { item: TodoItem }) {
  const { _ } = useTranslation()
  let then: ReactNode = null
  if (item.state === 'done' && item.doneAt) {
    then = (
      <span title={dateTime(item.doneAt)}>
        {item.changedBy ? (
          <span className={`[&.by-owner]:text-accent [&.by-talk]:text-[#8fb8ff] [&.by-work]:text-model by-${item.changedBy}`}>{whoLabel(item.changedBy)}</span>
        ) : null}
        {` ${_('checked it off {{when}}', { when: shortWhen(item.doneAt) })}`}
      </span>
    )
  } else if (item.changedBy && item.changedAt) {
    then = (
      <span title={dateTime(item.changedAt)}>
        <span className={`[&.by-owner]:text-accent [&.by-talk]:text-[#8fb8ff] [&.by-work]:text-model by-${item.changedBy}`}>{whoLabel(item.changedBy)}</span>
        {` ${_('changed it {{when}}', { when: shortWhen(item.changedAt) })}`}
      </span>
    )
  }
  return (
    <div className="flex flex-wrap gap-x-1.5 gap-y-0.5 text-xs text-muted mt-0.25">
      <span>
        <span className={`[&.by-owner]:text-accent [&.by-talk]:text-[#8fb8ff] [&.by-work]:text-model by-${item.by}`}>{whoLabel(item.by)}</span>
        {item.at !== undefined ? <span title={dateTime(item.at)}>{` ${_('wrote it {{when}}', { when: shortWhen(item.at) })}`}</span> : null}
      </span>
      {then ? (
        <>
          <span className="text-faint">·</span>
          {then}
        </>
      ) : null}
    </div>
  )
}

/** Changing the text and note (and, for a waiting one, what it waits on). Only what changed is sent. */
function EditForm({ item }: { item: TodoItem }) {
  const { _ } = useTranslation()
  const [text, setText] = useState(item.text)
  const [note, setNote] = useState(item.note ?? '')
  const [waitingFor, setWaitingFor] = useState(item.waitingFor ?? '')
  const [busy, setBusy] = useState(false)
  const waiting = item.state === 'waiting'
  const submit = async () => {
    const edit: Record<string, unknown> = { id: item.id }
    if (text.trim() !== item.text) edit.text = text.trim()
    if (note.trim() !== (item.note ?? '')) edit.note = note.trim()
    if (waiting && waitingFor.trim() !== (item.waitingFor ?? '')) edit.waitingFor = waitingFor.trim()
    if (Object.keys(edit).length === 1) return stopEditing()
    setBusy(true)
    await change(item.id, [edit])
    setBusy(false)
  }
  return (
    <form
      className="todo-form flex flex-col gap-1.5 my-1"
      onSubmit={(ev) => {
        ev.preventDefault()
        void submit()
      }}
    >
      <textarea rows={2} maxLength={500} required aria-label={_('What to do')} value={text} onChange={(ev) => setText(ev.target.value)} autoFocus />
      <input
        type="text"
        maxLength={300}
        placeholder={_('Note (optional; clear it to remove it)')}
        aria-label={_('Notes')}
        value={note}
        onChange={(ev) => setNote(ev.target.value)}
      />
      {waiting ? (
        <input
          type="text"
          maxLength={200}
          placeholder={_('Waiting on whom, for what')}
          aria-label={_('What it is waiting on')}
          value={waitingFor}
          onChange={(ev) => setWaitingFor(ev.target.value)}
        />
      ) : null}
      <div className="row">
        <button type="submit" className="small primary" disabled={busy}>
          {_('Save')}
        </button>
        <button
          type="button"
          className="small"
          onClick={() => {
            stopEditing()
            clearTodoError(item.id)
          }}
        >
          {_('Cancel')}
        </button>
      </div>
    </form>
  )
}

/** Marking it as waiting on someone: what for must be said. */
function WaitForm({ item }: { item: TodoItem }) {
  const { _ } = useTranslation()
  const [waitingFor, setWaitingFor] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    setBusy(true)
    await change(item.id, [{ id: item.id, waitingFor: waitingFor.trim() }])
    setBusy(false)
  }
  return (
    <form
      className="todo-form row my-1 gap-1.5"
      onSubmit={(ev) => {
        ev.preventDefault()
        void submit()
      }}
    >
      <input
        type="text"
        maxLength={200}
        required
        placeholder={_('Waiting on whom, for what; for example: Steve bringing the blast furnace materials')}
        aria-label={_('What it is waiting on')}
        value={waitingFor}
        onChange={(ev) => setWaitingFor(ev.target.value)}
        autoFocus
      />
      <button type="submit" className="small primary" disabled={busy}>
        {_('Mark as waiting')}
      </button>
      <button
        type="button"
        className="small"
        onClick={() => {
          stopEditing()
          clearTodoError(item.id)
        }}
      >
        {_('Cancel')}
      </button>
    </form>
  )
}

/** One item, as an <li> for a <ul className="todo-list">. compact: the "Now" page's, whose only action is checking it off. */
export function TodoRow({ item, compact = false }: { item: TodoItem; compact?: boolean }) {
  const { _ } = useTranslation()
  const ui = useTodoUi()
  const done = item.state === 'done'
  const waiting = item.state === 'waiting'
  const editing = ui.editing?.id === item.id ? ui.editing.mode : null
  const error = ui.errors.get(item.id)
  const actions = compact ? null : (
    <div className="flex gap-1.5 phone:[grid-column:2]">
      <button type="button" className="small" disabled={editing !== null} onClick={() => startEditing(item.id, 'edit')}>
        {_('Change')}
      </button>
      {item.state === 'open' ? (
        <button
          type="button"
          className="small"
          disabled={editing !== null}
          title={_('This is stuck waiting on someone or something')}
          onClick={() => startEditing(item.id, 'wait')}
        >
          {_('Waiting on…')}
        </button>
      ) : waiting ? (
        <RunButton className="small" title={_('Reopen: no longer waiting, carry on with it')} run={() => change(item.id, [{ id: item.id, state: 'open' }])}>
          {_('Stop waiting')}
        </RunButton>
      ) : null}
      <RunButton
        className="small danger"
        title={_('Remove it from the list (not the same as done)')}
        run={() => {
          if (
            !confirm(
              _('Remove item {{id}} from the list?\n{{text}}\n(If it is done, click ✓; there is no need to remove it.)', { id: item.id, text: item.text }),
            )
          )
            return undefined
          return removeTodo(item.id).then(
            () => clearTodoError(item.id),
            (e: unknown) => {
              if (!(e instanceof ApiError && e.status === 401)) setError(item.id, messageOf(e))
            },
          )
        }}
      >
        {_('Remove…')}
      </RunButton>
    </div>
  )
  return (
    <li
      className={`todo grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-2.5 gap-y-0.5 items-start py-2.25 border-t border-t-line first:border-t-0 [&.compact]:py-1.5 phone:grid-cols-[auto_minmax(0,1fr)] s-${item.state}${compact ? ' compact' : ''}`}
    >
      <RunButton
        className={`todo-check size-6 p-0 rounded-md text-md leading-none text-faint mt-0.25 hover:not-disabled:text-ok hover:not-disabled:border-ok hover:not-disabled:bg-ok-bg [&.done]:text-ok [&.done]:border-[#24502f] [&.done]:bg-ok-bg [&.done]:hover:not-disabled:text-warn [&.done]:hover:not-disabled:border-warn [&.done]:hover:not-disabled:bg-warn-bg ${done ? 'done' : ''}`}
        title={done ? _('Reopen: not done yet') : _('Mark as done')}
        aria-label={done ? _('Reopen item {{id}}', { id: item.id }) : _('Mark item {{id}} as done', { id: item.id })}
        run={() => change(item.id, [{ id: item.id, state: done ? 'open' : 'done' }])}
      >
        {done ? '↺' : '✓'}
      </RunButton>
      <div className="min-w-0">
        {editing === 'edit' ? (
          <EditForm item={item} />
        ) : (
          <>
            <div className="todo-text flex flex-wrap gap-x-2 gap-y-0.5 items-baseline wrap-anywhere">
              <span className="todo-id font-mono text-xs leading-[normal] font-normal text-faint">{`#${item.id}`}</span>
              <span>{item.text}</span>
              {waiting ? <span className="chip warn">{_('Waiting on someone')}</span> : null}
            </div>
            {waiting ? (
              <div className="text-md text-warn">
                <span className="muted">{_('Waiting on: ')}</span>
                {item.waitingFor ?? _('(did not say what for)')}
              </div>
            ) : null}
            {item.note ? (
              <div className="text-md text-text">
                <span className="muted">{_('Note: ')}</span>
                {item.note}
              </div>
            ) : null}
            {editing === 'wait' ? <WaitForm item={item} /> : null}
            {compact ? null : <MetaLine item={item} />}
          </>
        )}
        {error ? (
          <p className="error" role="alert">
            {_('Could not change it: {{error}}', { error })}
          </p>
        ) : null}
      </div>
      {editing === 'edit' ? null : actions}
    </li>
  )
}

/** Refusals for items no longer on the list (just removed elsewhere): above the list, each until "Got it". */
export function OrphanErrors({ items }: { items: readonly TodoItem[] }) {
  const { _ } = useTranslation()
  const { errors } = useTodoUi()
  const gone = [...errors].filter(([id]) => !items.some((i) => i.id === id))
  if (gone.length === 0) return null
  return (
    <div className="todo-orphans" role="alert">
      {gone.map(([id, message]) => (
        <p key={id} className="error">
          {`${_('Could not change item {{id}} (it is no longer on the list; it may have just been removed): {{message}}', { id, message })} `}
          <button type="button" className="small" onClick={() => clearTodoError(id)}>
            {_('Got it')}
          </button>
        </p>
      ))}
    </div>
  )
}

/** The box for adding an item. full: with the note field (the Todo page); without, the one line on the "Now" page. */
export function AddForm({ full = false }: { full?: boolean }) {
  const { _ } = useTranslation()
  const draft = todoDraft.use()
  const [busy, setBusy] = useState(false)
  const [error, setAddError] = useState<string | null>(null)
  const submit = async () => {
    const text = draft.text.trim()
    const note = full ? draft.note.trim() : ''
    setBusy(true)
    try {
      await editTodo({ add: [{ text, ...(note ? { note } : {}) }] })
      todoDraft.set((d) => (full ? { text: '', note: '' } : { ...d, text: '' }))
      setAddError(null)
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return
      setAddError(_('Could not add it: {{message}}', { message: messageOf(e) }))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form
      className={`todo-add mt-1 mb-2 in-[.now-todo]:mt-2 in-[.now-todo]:mb-0 ${full ? 'full' : ''}`}
      onSubmit={(ev) => {
        ev.preventDefault()
        void submit()
      }}
    >
      <div className="todo-add-row flex gap-2 phone:flex-wrap">
        <input
          type="text"
          maxLength={500}
          required
          placeholder={_('Add something to do')}
          aria-label={_('What to do')}
          value={draft.text}
          onChange={(ev) => todoDraft.set((d) => ({ ...d, text: ev.target.value }))}
        />
        {full ? (
          <input
            type="text"
            maxLength={300}
            placeholder={_('Note (optional)')}
            aria-label={_('Notes')}
            value={draft.note}
            onChange={(ev) => todoDraft.set((d) => ({ ...d, note: ev.target.value }))}
          />
        ) : null}
        <button type="submit" className={full ? 'primary' : 'small'} disabled={busy}>
          {_('Add item')}
        </button>
      </div>
      <p className="error" role="alert" hidden={error === null}>
        {error}
      </p>
    </form>
  )
}
