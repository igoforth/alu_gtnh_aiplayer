'use client'

// "Knowledge → Memory": the notes it keeps for itself (key → a paragraph), shown to it every turn. You can change a
// note's text or key (a new key renames it), delete one, or add one.

import { useEffect, useState } from 'react'
import { ActButton, Empty, LoadError, ProgressBar } from '@/components/ui'
import { _, useTranslation } from '@/i18n'
import { api } from '@/lib/api'
import { dateTime, num } from '@/lib/format'
import { createStore } from '@/lib/store'
import { Loading, messageOf, sessionLost } from './common'

interface MemoryNote {
  key: string
  text: string
  updatedAt: number
}

interface MemoryAnswer {
  notes: MemoryNote[]
  totalChars: number
  maxChars: number
}

/** The last answer, kept between visits (coming back shows it while it loads again), and why the last load failed. */
const memoryStore = createStore<{ data: MemoryAnswer | null; error: string | null }>({ data: null, error: null })

async function loadMemory(): Promise<void> {
  try {
    memoryStore.set({ data: await api<MemoryAnswer>('GET', '/memory'), error: null })
  } catch (e) {
    if (!sessionLost(e)) memoryStore.set((s) => ({ ...s, error: _('Could not load the memory: {{message}}', { message: messageOf(e) }) }))
  }
}

const showAnswer = (data: MemoryAnswer | undefined) => {
  if (data) memoryStore.set({ data, error: null })
}

/** One note to edit, or (note null) the row that adds one. */
function MemoryRow({ note, onAdded }: { note: MemoryNote | null; onAdded?: () => void }) {
  const { _ } = useTranslation()
  const [key, setKey] = useState(note?.key ?? '')
  const [text, setText] = useState(note?.text ?? '')
  return (
    <div className="memo grid grid-cols-[minmax(140px,240px)_minmax(0,1fr)_auto] gap-2.5 items-start py-2.5 border-t border-t-line first:border-t-0 phone:grid-cols-[minmax(0,1fr)]">
      <div className="memo-key">
        <input
          type="text"
          value={key}
          maxLength={64}
          placeholder={_('Key, e.g. home:base')}
          aria-label={_('Key')}
          spellCheck={false}
          onChange={(ev) => setKey(ev.target.value)}
        />
        {note ? <p className="hint">{_('Updated {{when}}', { when: dateTime(note.updatedAt) })}</p> : null}
      </div>
      <div className="memo-text">
        <textarea rows={2} value={text} maxLength={1000} placeholder={_('Content')} aria-label={_('Content')} onChange={(ev) => setText(ev.target.value)} />
      </div>
      <div className="flex flex-col gap-1.5 phone:flex-row">
        <ActButton
          className={note ? 'small' : 'small primary'}
          run={() => api<MemoryAnswer>('PUT', '/memory', { key, text, ...(note ? { previousKey: note.key } : {}) })}
          ok={_('Saved')}
          after={(next) => {
            showAnswer(next)
            if (next) onAdded?.()
          }}
        >
          {note ? _('Save') : _('Add')}
        </ActButton>
        {note ? (
          <ActButton
            className="small danger"
            run={() =>
              confirm(_('Delete the memory note "{{note}}"?', { note: note.key })) ? api<MemoryAnswer>('DELETE', '/memory', { key: note.key }) : undefined
            }
            ok={_('Deleted')}
            after={showAnswer}
          >
            {_('Delete')}
          </ActButton>
        ) : null}
      </div>
    </div>
  )
}

function Memory({ data }: { data: MemoryAnswer }) {
  const { _ } = useTranslation()
  /** Bumped after a note is added, so the adding row starts empty again. */
  const [added, setAdded] = useState(0)
  const ratio = data.maxChars > 0 ? data.totalChars / data.maxChars : 0
  return (
    <div className="stack">
      <div className="card">
        <div className="card-head">
          <h2>{data.notes.length === 1 ? _('It remembers 1 note') : _('It remembers {{n}} notes', { n: data.notes.length })}</h2>
          <span className={ratio > 0.9 ? 'warn' : 'muted'}>
            {_('{{used}} / {{max}} characters used', { used: num(data.totalChars), max: num(data.maxChars) })}
          </span>
        </div>
        <ProgressBar ratio={ratio} tone={ratio > 0.9 ? 'warn' : ''} />
        <p className="muted">
          {_(
            'These are the notes it keeps for itself, and it sees them every turn (hence the limit on their total length, set in "Settings → Limits"). You can edit them directly too; changing a key renames the note.',
          )}
        </p>
        {data.notes.length === 0 ? (
          <Empty
            title={_('It has not noted anything yet')}
            hint={_('It takes notes by itself (for example the names and uses of homes), and you can add one for it below.')}
          />
        ) : (
          <div className="flex flex-col">
            {data.notes.map((note) => (
              // A saved note comes back with a new time, and its row starts again from what was saved
              <MemoryRow key={`${note.key}\u0000${note.updatedAt}`} note={note} />
            ))}
          </div>
        )}
      </div>
      <div className="card">
        <h2>{_('New note')}</h2>
        <div className="flex flex-col">
          <MemoryRow key={added} note={null} onAdded={() => setAdded((n) => n + 1)} />
        </div>
      </div>
    </div>
  )
}

export function MemoryPane({ visit }: { visit: number }) {
  const { data, error } = memoryStore.use()
  // biome-ignore lint/correctness/useExhaustiveDependencies: every visit to the tab loads it again, as entering the page did
  useEffect(() => {
    void loadMemory()
  }, [visit])
  if (error) return <LoadError message={error} retry={() => void loadMemory()} />
  return data ? <Memory data={data} /> : <Loading />
}
