'use client'

// "Knowledge → Base methods": the records of how this base makes things, where things are and how its parts are arranged
// (GET/PUT/DELETE /api/methods), kept per world. The owner teaches it here: which method a class of parts uses, what is
// taken ready-made instead of being made, which of two methods to use when they cost the same, which recipe a thing
// uses, which methods come first when nothing more specific applies, what a machine is dedicated to, the named
// locations and the setups. What it decided itself is here too, marked as set by itself. Each kind is listed
// apart; a kind the backend adds later is still listed (from the line the backend gives) even though this page does not
// know it. A wrong entry (a method name it does not know, a recipe that does not make that thing) is rejected by the
// backend, and its words are shown under the form as they are. What each kind is lives in method-kinds.tsx.

import { type SubmitEvent, useEffect, useRef, useState } from 'react'
import { Fields, SubmitRow, useFields } from '@/components/form'
import { ActButton, Badge, Empty, LoadError, Segmented } from '@/components/ui'
import { _, useTranslation } from '@/i18n'
import { api, errorText, sessionLost } from '@/lib/api'
import { dateTime, when } from '@/lib/format'
import { createStore } from '@/lib/store'
import { Loading, WorldNote, useVisit } from './common'
import { KINDS, type Kind, type MethodEntry, type Values, staleOf, textOf } from './method-kinds'

interface MethodsAnswer {
  available: boolean
  entries?: MethodEntry[]
}

type Who = '' | 'owner' | 'self'

interface MethodsView {
  data: MethodsAnswer | null
  /** Why the last load failed. */
  failed: string | null
  /** The filters: who set it, and words. */
  who: Who
  query: string
  /** The entry being changed (its key; 'new:<kind>' is adding one), and the form's error. */
  editing: string | null
  error: string
  /** For a specific thing recorded as a class (ore:plateSteel): the item its form starts from. */
  picked: Record<string, string>
}

const store = createStore<MethodsView>({ data: null, failed: null, who: '', query: '', editing: null, error: '', picked: {} })
const update = store.patch
/** Set when the viewer opens a form, so it takes the focus (not when it is drawn again on coming back). */
let focusForm = false

/** Loads the entries; `patch` goes in with them (closing a form once the list it changed is there). */
async function load(patch: Partial<MethodsView> = {}): Promise<void> {
  try {
    update({ data: await api<MethodsAnswer>('GET', '/methods'), failed: null, ...patch })
  } catch (e) {
    if (!sessionLost(e)) update({ failed: _('Could not load the base methods: {{message}}', { message: errorText(e) }), ...patch })
  }
}

/** Opens the form for an entry (or, with 'new:<kind>', for adding one). */
async function edit(key: string): Promise<void> {
  const v = store.get()
  const m = v.data?.entries?.find((x) => x.key === key)
  let picked = v.picked
  // One recorded for a class of things (ore:plateSteel): find the recipe output whose name matches, and start the form from its id
  if (m?.kind === 'thing' && /^(ore|any):/.test(m.thing ?? '') && picked[m.key] === undefined) {
    const outs = (m.recipe?.out ?? []).map(([k]) => k)
    let item = outs[0]
    try {
      const names = (await api<{ names?: Record<string, unknown> }>('GET', `/items/names?q=${encodeURIComponent(outs.join(','))}`)).names ?? {}
      item = outs.find((k) => names[k] === m.name) ?? outs[0]
    } catch {
      /* start from the first output */
    }
    if (item !== undefined) picked = { ...picked, [m.key]: item }
  }
  focusForm = true
  update({ editing: key, error: '', picked })
}

function EntryView({ m, editing }: { m: MethodEntry; editing: boolean }) {
  const { _ } = useTranslation()
  const known = KINDS[m.kind]
  return (
    <>
      {known ? <known.View m={m} /> : <div className="m-main mono">{m.line ?? m.key}</div>}
      <div className="[grid-area:meta] flex flex-wrap gap-x-2.5 gap-y-1 items-center text-sm">
        {m.by === 'owner' ? <Badge text={_('Set by you')} tone="ok" /> : <span className="badge self">{_('Set by itself')}</span>}
        <span className="muted" title={m.at !== undefined ? dateTime(m.at) : undefined}>
          {m.at ? when(m.at) : ''}
        </span>
        {m.why ? (
          <span className="text-text">
            <span className="muted">{_('Reason: ')}</span>
            {m.why}
          </span>
        ) : (
          <span className="text-faint">{_('No reason given')}</span>
        )}
      </div>
      <div className="[grid-area:actions] flex gap-1.5 self-start">
        {known ? (
          <button type="button" className="small" disabled={editing} onClick={() => void edit(m.key)}>
            {_('Change')}
          </button>
        ) : null}
        <ActButton
          className="small danger"
          disabled={editing}
          run={() =>
            confirm(_('Remove this entry from the base methods?\n{{summary}}', { summary: known?.summary(m) ?? m.line ?? m.key }))
              ? api('DELETE', '/methods', { key: m.key })
              : undefined
          }
          ok={_('Removed')}
          after={(res) => {
            if (res) void load()
          }}
        >
          {_('Remove…')}
        </ActButton>
      </div>
    </>
  )
}

// ── Changing an entry, adding one ──

function MethodForm({ kind, m, error, picked }: { kind: string; m: MethodEntry | null; error: string; picked: string | undefined }) {
  const { _ } = useTranslation()
  const known = KINDS[kind] as Kind
  const form = useFields<Values>(() => ({ ...known.start(m, picked), why: m?.why ?? '' }))
  const value = (name: string) => (form[0][name] ?? '').trim()
  const [busy, setBusy] = useState(false)
  const root = useRef<HTMLFormElement>(null)
  useEffect(() => {
    if (!focusForm) return
    focusForm = false
    root.current?.querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea')?.focus()
  }, [])

  const submit = async (ev: SubmitEvent<HTMLFormElement>) => {
    ev.preventDefault()
    let payload: Record<string, unknown>
    try {
      payload = { ...known.payload(value), why: value('why') }
    } catch (e) {
      update({ error: errorText(e) })
      return
    }
    setBusy(true)
    try {
      const res = await api<{ entry?: { key?: string } }>('PUT', '/methods', payload)
      // Its key changed (another prefix, material, position, thing or name): the new one is recorded, so the old one goes
      if (m && res.entry?.key && res.entry.key !== m.key) await api('DELETE', '/methods', { key: m.key })
      await load({ editing: null, error: '' })
    } catch (e) {
      if (sessionLost(e)) return
      // The backend's words (the same sentence it sees when it uses the tool; English)
      update({ error: _('Could not record it: {{message}}', { message: errorText(e) }) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <form ref={root} className="method-form" onSubmit={(ev) => void submit(ev)}>
      <Fields
        form={form}
        ids="mf-"
        fields={[
          ...known.fields(form, m),
          {
            control: 'textarea',
            name: 'why',
            label: _('Why'),
            hint: m?.by === 'self' ? _('It set this entry itself; once you save it, it counts as set by you.') : '',
            wide: true,
            rows: 2,
            maxLength: 200,
            placeholder: _('Why it is set this way (one sentence; it can see this)'),
          },
        ]}
      />
      <p className="error" role="alert" hidden={!error}>
        {error}
      </p>
      <SubmitRow busy={busy} label={m ? _('Save') : _('Record it')}>
        <button type="button" onClick={() => update({ editing: null, error: '' })}>
          {_('Cancel')}
        </button>
      </SubmitRow>
    </form>
  )
}

/** The entries of one kind. One the backend has and this page does not know is listed as given, and can only be removed. */
function Section({ kind, list, total, v }: { kind: string; list: MethodEntry[]; total: number; v: MethodsView }) {
  const { _, t } = useTranslation()
  const known = KINDS[kind]
  const title = known ? t(known.title) : kind
  const adding = v.editing === `new:${kind}`
  const canAdd = known && !(kind === 'order' && total > 0)
  return (
    <section className="card methods" aria-label={title}>
      <div className="card-head">
        <h2>
          {title}
          <span className="muted text-md font-medium">{` ${total}`}</span>
        </h2>
        {canAdd && !adding ? (
          <button type="button" className="small" onClick={() => void edit(`new:${kind}`)}>
            {kind === 'order' ? _('Write one') : _('Add one')}
          </button>
        ) : null}
      </div>
      <p className="hint">{known ? t(known.hint) : _('The panel does not know this kind yet: it is listed as the brain gives it and can only be removed.')}</p>
      {adding ? <MethodForm kind={kind} m={null} error={v.error} picked={undefined} /> : null}
      {list.length === 0 ? (
        <p className="muted">{total === 0 ? (kind === 'order' ? _('Not set yet.') : _('None yet.')) : _('Filtered out.')}</p>
      ) : (
        <ul className="list-none m-0 p-0">
          {list.map((m) => (
            <li
              key={m.key}
              className={`method grid grid-cols-[minmax(0,1fr)_auto] [grid-template-areas:'main_actions'_'meta_actions'] gap-x-3 gap-y-0.5 py-2.25 border-t border-t-line first:border-t-0 [&.stale]:[background:linear-gradient(90deg,var(--bad-bg),transparent_70%)] [&.stale]:pl-2 [&.stale]:-ml-2 [&.stale]:border-l-2 [&.stale]:border-l-bad phone:[grid-template-areas:'main'_'meta'_'actions'] phone:grid-cols-[minmax(0,1fr)] ${staleOf(m) ? 'stale' : ''}`}
            >
              {v.editing === m.key ? (
                <MethodForm kind={kind} m={m} error={v.error} picked={v.picked[m.key]} />
              ) : (
                <EntryView m={m} editing={v.editing !== null} />
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function Methods({ v, data }: { v: MethodsView; data: MethodsAnswer }) {
  const { _ } = useTranslation()
  if (!data.available) return <Empty title={_('This brain has no base methods')} hint={_('The backend does not provide this store.')} />
  const all = data.entries ?? []
  const q = v.query.trim().toLowerCase()
  const shown = all.filter((m) => (!v.who || m.by === v.who) && (!q || textOf(m).toLowerCase().includes(q)))
  const stale = all.filter(staleOf)
  const kinds = [...new Set([...Object.keys(KINDS), ...all.map((m) => m.kind)])]
  return (
    <>
      <p className="muted">
        {_(
          'Records of how this base makes things, where things are and how its parts are arranged: what you taught it and what it decided itself, {{n}} in all. It follows them when working out how much material a thing needs (what plates are made with, what is taken ready-made instead of being made, which recipe steel rods use, which machine is dedicated to what), and it also sees the relevant entry when looking up methods or machines; locations and setups are what it looks up to find a place or to run a part of the base. Entries added or changed here count as set by you, and the next use follows the new version.',
          { n: all.length },
        )}
      </p>
      <WorldNote />
      {stale.length > 0 ? (
        <div className="notice warn" role="note">
          <strong>{stale.length === 1 ? _('1 entry no longer matches') : _('{{n}} entries no longer match', { n: stale.length })}</strong>
          <span>
            {_(
              ': the recipes, methods or items they mention cannot be found in the current recipe book or item table (most likely they were re-exported). When it uses one, it says plainly that the entry is stale; you can change them or remove them. They are the ones marked red below.',
            )}
          </span>
        </div>
      ) : null}
      <div className="row filters">
        <Segmented<Who>
          options={[
            { value: '', label: _('All') },
            { value: 'owner', label: _('Set by you') },
            { value: 'self', label: _('Set by itself') },
          ]}
          value={v.who}
          onChange={(who) => update({ who })}
          label={_('Who set it')}
        />
        <input
          id="methods-q"
          type="search"
          value={v.query}
          placeholder={_('Search: methods, parts, things, coordinates, reasons…')}
          aria-label={_('Search the base methods')}
          onChange={(ev) => update({ query: ev.target.value })}
        />
      </div>
      {kinds.map((kind) => (
        <Section key={kind} kind={kind} list={shown.filter((m) => m.kind === kind)} total={all.filter((m) => m.kind === kind).length} v={v} />
      ))}
    </>
  )
}

export function MethodsPane({ visit }: { visit: number }) {
  const v = store.use()
  useVisit(load, visit)
  if (v.failed) return <LoadError message={v.failed} retry={() => void load()} />
  return v.data ? <Methods v={v} data={v.data} /> : <Loading />
}
