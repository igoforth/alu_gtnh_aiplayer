'use client'

// The lower half of the "Now" page's left column: what is still open on the todo list, the last few steps, and a box
// to tell it something.

import { useRef, useState } from 'react'
import { Empty, LINK, withLink } from '@/components/ui'
import { N_, useTranslation } from '@/i18n'
import { act } from '@/lib/api'
import { actions, usePanel } from '@/lib/data'
import { clock } from '@/lib/format'
import { describeArgs, recentActivity } from '@/lib/logmodel'
import { useTimeline } from '@/lib/logstore'
import { itemName, useItemNames } from '@/lib/names'
import { createStore } from '@/lib/store'
import { AddForm, TodoRow } from '@/views/todo/todo'
import type { HelpersStatus } from './types'
import { agentsOf } from './work'

// ── The todo list's unfinished items ──

/** At most this many are listed (the rest are on the Todo page). */
const TODO_SHOWN = 8

export function TodoCard() {
  const { _ } = useTranslation()
  const data = usePanel().todo
  if (!data || !data.available) return null
  const pending = (data.items ?? []).filter((i) => i.state !== 'done')
  const c = data.counts ?? {}
  return (
    <div className="card now-todo">
      <div className="card-head">
        <h3>
          {_('Todo list')}
          <span className="muted text-md font-medium">
            {pending.length > 0 ? ` ${_('{{open}} open · {{waiting}} waiting on someone', { open: c.open ?? 0, waiting: c.waiting ?? 0 })}` : ''}
          </span>
        </h3>
        <a className="more" href="#todo">
          {(c.done ?? 0) > 0 ? _('Open the todo list ({{n}} done)', { n: c.done }) : _('Open the todo list')}
        </a>
      </div>
      {pending.length === 0 ? (
        <p className="muted">{_('Nothing to do on the todo list.')}</p>
      ) : (
        <ul className="todo-list max-h-90 overflow-y-auto">
          {pending.slice(0, TODO_SHOWN).map((i) => (
            <TodoRow key={i.id} item={i} compact />
          ))}
        </ul>
      )}
      {pending.length > TODO_SHOWN ? (
        <p className="hint">
          {withLink(
            pending.length - TODO_SHOWN === 1
              ? _('1 more: {{link}}', { link: LINK })
              : _('{{n}} more: {{link}}', { n: pending.length - TODO_SHOWN, link: LINK }),
            <a href="#todo">{_('see the todo list')}</a>,
          )}
        </p>
      ) : null}
      <AddForm />
    </div>
  )
}

// ── The last few steps ──

/** Each kind of row's tag: its label (a key: show it with t(); empty for the row's own) and color. */
const FEED_TAGS: Record<string, [string, string]> = {
  say: ['', 'say'],
  heard: ['', '[--tone:var(--accent)] [--tone-bg:var(--accent-bg)]'],
  step: [N_('Model'), 'model'],
  tool: ['', 'model'],
  run: ['', 'routine'],
  relay: ['', 'model'],
  error: [N_('Error'), 'bad'],
}

export function Feed() {
  const { _, t } = useTranslation()
  const { items } = useTimeline()
  const s = usePanel()
  useItemNames()
  const live = new Set<number | string>()
  for (const a of agentsOf(s)) {
    const id = a.turn?.id ?? a.model?.turn
    if (id !== undefined) live.add(id)
  }
  // A helper thinking: its stretch is numbered h:h3
  for (const r of (s.status?.helpers as HelpersStatus | null | undefined)?.running ?? []) live.add(`h:${r.id}`)
  const rows = recentActivity(items, 14, live)
  return (
    <>
      <div className="card-head">
        <h3>{_('Recent steps')}</h3>
        <a className="more" href="#chat">
          {_('See everything on the Chat page')}
        </a>
      </div>
      {rows.length === 0 ? (
        <Empty title={_('No activity yet')} hint={_('Say something to it, or call its name in the game.')} />
      ) : (
        <ol className="feed list-none m-0 p-0">
          {rows.map((r) => {
            const [key, tone] = Object.hasOwn(FEED_TAGS, r.kind) ? (FEED_TAGS[r.kind] ?? ['', '']) : ['', '']
            const label = key ? t(key) : ''
            const pending = r.pending && (r.kind !== 'tool' || (r.turn !== undefined && live.has(r.turn)))
            return (
              <li
                key={r.key}
                className={`feed-row grid grid-cols-[auto_auto_minmax(0,1fr)] gap-2 items-baseline py-0.75 text-md k-${r.kind}${r.isError ? ' is-error' : ''}${pending ? ' pending' : ''}`}
              >
                <time className="time">{clock(r.time)}</time>
                {r.kind === 'tool' ? (
                  <span className="feed-tool">{r.label}</span>
                ) : (
                  <span
                    className={`tag max-w-[11em] overflow-hidden text-ellipsis ${tone}${r.channel ? ` at-${r.channel}` : ''}`}
                    title={r.program ? _('The program said this for it; the model did not write it') : ''}
                  >
                    {r.program ? _('{{label}} · said by the program', { label: label || r.label }) : label || r.label}
                  </span>
                )}
                <span className="truncate text-muted in-[.feed-row.k-say]:text-text in-[.feed-row.k-heard]:text-text in-[.feed-row.is-error]:text-bad in-[.feed-row.pending]:text-warn">
                  {r.kind === 'tool' && r.args ? (
                    <span className="text-text">{`${describeArgs(r.argsFull ?? r.args, itemName) ?? r.args.slice(0, 48)} `}</span>
                  ) : null}
                  {r.kind !== 'tool'
                    ? r.text
                    : r.pending
                      ? r.turn !== undefined && live.has(r.turn)
                        ? _('(not back yet)')
                        : _('(no result recorded)')
                      : `→ ${r.text}`}
                </span>
              </li>
            )
          })}
        </ol>
      )}
    </>
  )
}

// ── One line to tell it something ──

/** What is typed and not sent yet: it survives moving between pages. */
const sayDraft = createStore('')

export function Say() {
  const { _ } = useTranslation()
  const text = sayDraft.use()
  const [busy, setBusy] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const send = async () => {
    const said = text.trim()
    if (!said) return
    setBusy(true)
    const ok = await act(() => actions.command(said), _('Sent to it'))
    setBusy(false)
    if (ok) sayDraft.set('')
    input.current?.focus()
  }
  return (
    <form
      className="flex gap-2"
      onSubmit={(ev) => {
        ev.preventDefault()
        void send()
      }}
    >
      <input
        ref={input}
        type="text"
        maxLength={2000}
        placeholder={_('Say something to it (only it sees this; it stays out of the game chat)')}
        aria-label={_('Give it an instruction')}
        value={text}
        onChange={(ev) => sayDraft.set(ev.target.value)}
      />
      <button type="submit" className="primary" disabled={busy}>
        {_('Send')}
      </button>
    </form>
  )
}
