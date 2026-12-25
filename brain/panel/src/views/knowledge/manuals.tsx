'use client'

// "Knowledge → Manuals": instructions it opens only when it is about to do a certain kind of work. The default ones ship
// with the program; editing one saves your own copy (the default stays, and "Restore default" goes back to it). You can
// write new ones, and it writes some itself.

import { type ReactNode, type SubmitEvent, useState } from 'react'
import { Fields, SubmitRow } from '@/components/form'
import { ActButton, Badge, Empty, LoadError } from '@/components/ui'
import { _, useTranslation } from '@/i18n'
import { act, api, errorText, sessionLost } from '@/lib/api'
import { num } from '@/lib/format'
import { createStore } from '@/lib/store'
import { Loading, useVisit } from './common'

interface Manual {
  name: string
  summary: string
  body: string
  /** default: shipped with the program; user: yours, or its own (self), or yours over a default (overridesDefault). */
  source: string
  self?: boolean
  overridesDefault?: boolean
  /** The default text under your changes. */
  default?: { summary: string; body: string }
}

interface ManualsAnswer {
  manuals?: Manual[]
  limits: { nameMaxChars: number; summaryMaxChars: number; bodyMaxChars: number }
  /** After a save: the manual saved. */
  saved?: { name: string }
}

interface Draft {
  name: string
  summary: string
  body: string
}

interface ManualsView {
  data: ManualsAnswer | null
  error: string | null
  /** The manual being read. */
  open: string | null
  /** The manual being edited: '' is a new one, null is none. */
  editing: string | null
  /** What the form holds so far. Kept when the tab is left and come back to, like the form itself. */
  draft: Draft
}

const EMPTY_DRAFT: Draft = { name: '', summary: '', body: '' }
const store = createStore<ManualsView>({ data: null, error: null, open: null, editing: null, draft: EMPTY_DRAFT })
const update = store.patch

async function loadManuals(): Promise<void> {
  // Writing one: loading would wash out what is typed
  if (store.get().editing !== null) return
  try {
    update({ data: await api<ManualsAnswer>('GET', '/manuals'), error: null })
  } catch (e) {
    if (!sessionLost(e)) update({ error: _('Could not load the manuals: {{message}}', { message: errorText(e) }) })
  }
}

function ManualBadge({ m }: { m: Manual }) {
  const { _ } = useTranslation()
  if (m.source === 'default') return <Badge text={_('Default')} />
  if (m.self) return <Badge text={_('Written by it')} tone="warn" />
  return m.overridesDefault ? <Badge text={_('Changed by you')} tone="warn" /> : <Badge text={_('Written by you')} tone="ok" />
}

/** Editing a manual; null is writing a new one. For a default manual, saving makes your copy and the default stays. */
function ManualForm({ manual, data, draft }: { manual: Manual | null; data: ManualsAnswer; draft: Draft }) {
  const { _ } = useTranslation()
  const [busy, setBusy] = useState(false)
  const limits = data.limits
  const isNew = manual === null
  // A default manual's name is fixed: a different name would not cover it any more
  const fixedName = !isNew && (manual.source === 'default' || manual.overridesDefault === true)
  const edit = (patch: Partial<Draft>) => store.set((v) => ({ ...v, draft: { ...v.draft, ...patch } }))
  const form = [draft, edit] as const
  const used = draft.body.trim().length

  const submit = async (ev: SubmitEvent<HTMLFormElement>) => {
    ev.preventDefault()
    const payload: Draft & { previousName?: string } = { name: draft.name.trim(), summary: draft.summary, body: draft.body }
    // Renaming one of yours: once the new name is saved, the old one goes
    if (!isNew && !fixedName && manual.name !== payload.name) payload.previousName = manual.name
    setBusy(true)
    const next = await act(() => api<ManualsAnswer>('PUT', '/manuals', payload), _('Saved; the next time it reads this manual it gets the new version'))
    setBusy(false)
    if (next) update({ data: next, error: null, editing: null, draft: EMPTY_DRAFT, open: next.saved?.name ?? payload.name })
  }

  return (
    <form className="stack" onSubmit={(ev) => void submit(ev)}>
      <Fields
        form={form}
        ids="mf-"
        fields={[
          {
            name: 'name',
            label: _('Name'),
            hint: fixedName
              ? _('A default manual cannot be renamed.')
              : _('It reads the manual by this name. Letters, digits, Chinese characters, underscores and hyphens; no spaces.'),
            maxLength: limits.nameMaxChars,
            required: true,
            disabled: fixedName,
            placeholder: _('e.g. ore processing'),
            spellCheck: false,
          },
          {
            name: 'summary',
            label: _('When to read this manual (one sentence)'),
            hint: _('This sentence always appears in the manual index it is given, and it decides from it whether to open this manual.'),
            wide: true,
            maxLength: limits.summaryMaxChars,
            required: true,
            placeholder: _('e.g. Read before setting up or running an ore processing line.'),
          },
        ]}
      />
      <div>
        <label htmlFor="mf-body">{_('Body text')}</label>
        <textarea
          id="mf-body"
          className="min-h-85"
          value={draft.body}
          required
          placeholder={_('The body, written for it to read. Markdown works.')}
          onChange={(ev) => edit({ body: ev.target.value })}
        />
        <div className="row">
          <span className={used > limits.bodyMaxChars ? 'error' : 'muted'}>
            {_('{{used}} / {{max}} characters', { used: num(used), max: num(limits.bodyMaxChars) })}
          </span>
        </div>
      </div>
      {!isNew && manual.source === 'default' ? (
        <p className="hint">
          {_(
            'This is a default manual shipped with the program. Once you save, it uses your edited copy; to switch back, click "Restore default" on this manual.',
          )}
        </p>
      ) : null}
      {!isNew && manual.default ? (
        <details className="fold">
          <summary>{_('Show the default content')}</summary>
          <p className="muted">{manual.default.summary}</p>
          <pre className="manual-text">{manual.default.body}</pre>
        </details>
      ) : null}
      <SubmitRow busy={busy}>
        <button type="button" onClick={() => update({ editing: null, draft: EMPTY_DRAFT })}>
          {_('Cancel')}
        </button>
      </SubmitRow>
    </form>
  )
}

function ManualDetail({ m, editing }: { m: Manual; editing: boolean }) {
  const { _ } = useTranslation()
  return (
    <div className="card detail">
      <div className="provider-head flex flex-wrap gap-2 items-center">
        <span className="name mono">{m.name}</span>
        <ManualBadge m={m} />
        <span className="flex-1" />
        <button
          type="button"
          className="small"
          disabled={editing}
          onClick={() => update({ editing: m.name, draft: { name: m.name, summary: m.summary, body: m.body } })}
        >
          {m.source === 'default' ? _('Modify') : _('Edit')}
        </button>
        {/* Your copy of a default manual: removing it restores the default. Yours and its own: delete */}
        {m.source === 'user' ? (
          <ActButton
            className="small danger"
            disabled={editing}
            run={() => {
              const question = m.overridesDefault
                ? _('Restore the manual "{{name}}" to the default? Your changes will be lost.', { name: m.name })
                : _('Delete the manual "{{name}}"?', { name: m.name })
              return confirm(question) ? api<ManualsAnswer>('DELETE', '/manuals', { name: m.name }) : undefined
            }}
            ok={m.overridesDefault ? _('Restored the default') : _('Deleted')}
            after={(next) => {
              if (next) update({ data: next, error: null })
            }}
          >
            {m.overridesDefault ? _('Restore default') : _('Delete')}
          </ActButton>
        ) : null}
      </div>
      <p>
        <span className="muted">{_('When to read: ')}</span>
        {m.summary}
      </p>
      <pre className="manual-text">{m.body}</pre>
      <p className="hint">{m.body.length === 1 ? _('Body text: 1 character.') : _('Body text: {{n}} characters.', { n: num(m.body.length) })}</p>
      {m.default ? (
        <details className="fold">
          <summary>{_('Show the default content (before your changes)')}</summary>
          <p className="muted">{m.default.summary}</p>
          <pre className="manual-text">{m.default.body}</pre>
        </details>
      ) : null}
    </div>
  )
}

function Manuals({ v, data }: { v: ManualsView; data: ManualsAnswer }) {
  const { _ } = useTranslation()
  const list = data.manuals ?? []
  const open = v.open !== null && list.some((m) => m.name === v.open) ? v.open : (list[0]?.name ?? null)
  const shown = list.find((m) => m.name === open)
  const editing = v.editing !== null
  let right: ReactNode
  if (v.editing === '') {
    right = (
      <div className="card detail">
        <h2>{_('New manual')}</h2>
        <ManualForm manual={null} data={data} draft={v.draft} />
      </div>
    )
  } else if (shown && v.editing === shown.name) {
    right = (
      <div className="card detail">
        <h2>{_('Manual: {{name}}', { name: shown.name })}</h2>
        <ManualForm manual={shown} data={data} draft={v.draft} />
      </div>
    )
  } else if (shown) right = <ManualDetail m={shown} editing={editing} />
  else {
    right = (
      <div className="card detail">
        <Empty title={_('No manuals yet')} />
      </div>
    )
  }
  return (
    <>
      <div className="row">
        <p className="muted fill">
          {_(
            'Manuals are instructions it opens only when it is about to do a certain kind of work; they are not given to the model every time, and the prompt lists only the name of each manual and its "when to read" sentence. The default manuals ship with the program. You can edit them (yours is used from then on, and you can restore the default at any time) or write new ones, such as "ore processing" or "how I want farms built"; complete methods it learns by itself are written down as manuals too.',
          )}
        </p>
        <button type="button" className="primary" disabled={editing} onClick={() => update({ editing: '', draft: EMPTY_DRAFT })}>
          {_('Write a new one')}
        </button>
      </div>
      <p className="hint">
        {_('Manuals hold in every world the server loads. What belongs to one world (where things are, how its base is arranged) goes into the base methods.')}
      </p>
      <div className="split">
        <ul className="picks" aria-label={_('Manuals')}>
          {list.map((m) => (
            <li key={m.name}>
              <button
                type="button"
                className="pick"
                aria-current={m.name === open && v.editing !== '' ? 'true' : 'false'}
                disabled={editing && v.editing !== m.name}
                onClick={() => update({ open: m.name })}
              >
                <span className="flex gap-2 items-baseline flex-wrap wrap-anywhere">
                  <span className="mono">{m.name}</span>
                  <ManualBadge m={m} />
                </span>
                <span className="line-clamp-2 text-xs text-muted">{m.summary}</span>
              </button>
            </li>
          ))}
        </ul>
        {right}
      </div>
    </>
  )
}

export function ManualsPane({ visit }: { visit: number }) {
  const v = store.use()
  useVisit(loadManuals, visit)
  if (v.error) return <LoadError message={v.error} retry={() => void loadManuals()} />
  return v.data ? <Manuals v={v} data={v.data} /> : <Loading />
}
