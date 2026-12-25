'use client'

// The Todo page: the todo list (GET/POST/DELETE /api/todo), what has been handed down and is still left. Both lines
// share it with the owner: the talk line and the work line add, change and check off items, and the owner here can add,
// change, check off, mark as waiting on someone, reopen and remove. Unfinished items (open, waiting) come first by
// number; the done ones after, in a block that folds away.

import { type ReactNode, useEffect, useState } from 'react'
import { Empty } from '@/components/ui'
import { useTranslation } from '@/i18n'
import { usePanel } from '@/lib/data'
import type { TodoList } from '@/lib/types'
import { WorldNote } from '../knowledge/common'
import type { PageProps } from '../types'
import { AddForm, OrphanErrors, type TodoUiState, TodoRow, stopEditing, useTodoUi } from './todo'

/** Whether the done block was open, kept while moving between pages. */
let doneWasOpen = false

/**
 * The list to show. While an item is being changed, a list a poll brings is not drawn yet (it would move things under
 * the viewer's hands); the list is taken again whenever the items' state changes (an edit refused, saved or cancelled).
 */
function useHeldWhileEditing(live: TodoList | null, ui: TodoUiState): TodoList | null {
  const [held, setHeld] = useState<{ ui: TodoUiState; todo: TodoList | null } | null>(null)
  if (!ui.editing) return live
  if (held?.ui !== ui) {
    setHeld({ ui, todo: live })
    return live
  }
  return held.todo
}

export function TodoPage(_props: PageProps) {
  const { _ } = useTranslation()
  const ui = useTodoUi()
  const data = useHeldWhileEditing(usePanel().todo, ui)
  const [doneOpen, setDoneOpen] = useState(doneWasOpen)
  // Leaving the page drops an edit half made
  useEffect(() => () => stopEditing(), [])

  const title = <h1 className="page-title">{_('Todo list')}</h1>
  const intro = (
    <p className="muted">
      {_(
        'What has been handed down and is still left. Both lines share this list with you: the talk line and the work line both add, change and check off items, and so can you. When there are open items and the work line is idle, it is woken up to do them. Changes made here count as yours.',
      )}
    </p>
  )
  let body: ReactNode
  if (!data) {
    body = (
      <>
        {title}
        {intro}
        <p className="muted loading">{_('Loading…')}</p>
      </>
    )
  } else if (!data.available) {
    body = (
      <>
        {title}
        <Empty title={_('This brain has no todo list')} hint={_('The backend does not provide this store.')} />
      </>
    )
  } else {
    const items = data.items ?? []
    const pending = items.filter((i) => i.state !== 'done')
    const done = items.filter((i) => i.state === 'done').sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0) || b.id - a.id)
    const c = data.counts ?? {}
    body = (
      <>
        <div className="row todo-head items-baseline mb-1">
          <h1 className="page-title fill">{_('Todo list')}</h1>
          <span className="muted">
            {_('{{open}} open · {{waiting}} waiting · {{done}} done', { open: c.open ?? 0, waiting: c.waiting ?? 0, done: c.done ?? 0 })}
          </span>
        </div>
        {intro}
        <WorldNote />
        <div className="card mb-3.5">
          <h2>{_('Still to do ({{n}})', { n: pending.length })}</h2>
          <AddForm full />
          <OrphanErrors items={items} />
          {pending.length === 0 ? (
            <Empty title={_('Nothing to do on the list')} hint={_('Add one above, or hand it something in chat and it will note it down itself.')} />
          ) : (
            <ul className="todo-list">
              {pending.map((i) => (
                <TodoRow key={i.id} item={i} />
              ))}
            </ul>
          )}
        </div>
        <details
          className="card todo-done group mb-3.5"
          open={doneOpen}
          onToggle={(ev) => {
            doneWasOpen = ev.currentTarget.open
            setDoneOpen(doneWasOpen)
          }}
        >
          <summary className="cursor-pointer flex gap-2 items-baseline list-none [&::-webkit-details-marker]:hidden before:content-['▸'] before:text-faint group-open:before:content-['▾']">
            <h2 className="m-0">{_('Done ({{n}})', { n: done.length })}</h2>
            <span className="muted">{_('(most recent first; only the last 20 are kept)')}</span>
          </summary>
          {done.length === 0 ? (
            <p className="muted">{_('Nothing done yet.')}</p>
          ) : (
            <ul className="todo-list">
              {done.map((i) => (
                <TodoRow key={i.id} item={i} />
              ))}
            </ul>
          )}
        </details>
      </>
    )
  }
  return (
    <section id="page-todo" className="page max-w-245" aria-label={_('Todo')}>
      {body}
    </section>
  )
}
