'use client'

// Schematics: the .schematic files on the game server, so this tab needs the game connection. View one (read from
// the game when opened, with the same viewer as drafts), see its materials, upload one, delete one.

import { type SyntheticEvent, useEffect, useRef, useState } from 'react'
import { ActButton, Badge, Empty, Field, LoadError } from '@/components/ui'
import { useTranslation } from '@/i18n'
import { apiUrl } from '@/lib/bot'
import { ApiError, api, fileToBase64 } from '@/lib/api'
import { fileSize, num } from '@/lib/format'
import { toast } from '@/lib/toast'
import { type PaneProps, usePaneList } from './pane'
import { blueprintProblem, errorMessage, kindsText, sizeText } from './text'
import type { BlueprintEntry, BlueprintList, BlueprintRead, BlueprintUpload, BlueprintView } from './types'
import { ByHandHint, type Part, ViewerBox, ViewerCard } from './viewer'

/** The most cells per side viewed at once (as for drafts); a wider schematic is viewed a part at a time, with no thumbnail. */
const MAX_SIDE = 256
/** The most cells the game reads at a time. A schematic that takes more gets no thumbnail (reading holds the game's main thread): it is read on View. */
const READ_MAX = 262144

/** What "View materials" shows under a row: the whole schematic's materials, or why they could not be read. */
type Materials = { data: BlueprintRead } | { error: string }

function MaterialList({ data }: { data: BlueprintRead }) {
  const { _ } = useTranslation()
  const materials = data.materials ?? []
  const byHand = materials.filter((m) => m.byHand).length
  return (
    <>
      <p className="muted">
        {data.blocks === 1
          ? _('{{size}}, 1 block, {{kinds}}.', { size: sizeText(data.size), kinds: kindsText(materials.length) })
          : _('{{size}}, {{n}} blocks, {{kinds}}.', { size: sizeText(data.size), n: num(data.blocks), kinds: kindsText(materials.length) })}
      </p>
      <div className="items">
        {materials.map((m) => {
          const id = `${m.id}${m.meta ? `/${m.meta}` : ''}`
          return (
            <span
              key={id}
              className={`item bg-raised rounded-sm py-0.25 px-1.75 text-sm [&.by-hand]:[outline:1px_dashed_#6a531d] ${m.byHand ? 'by-hand' : ''}`}
              title={m.byHand ? _('{{block}}\nIt does not place this; left for people: {{reason}}', { block: id, reason: m.byHand }) : id}
            >
              {`${m.name ?? m.id} × ${num(m.count)}`}
              {m.byHand ? <span className="warn">{` ${_('Place by hand')}`}</span> : null}
            </span>
          )
        })}
      </div>
      <ByHandHint n={byHand} />
    </>
  )
}

/**
 * The thumbnail: the brain reads the schematic from the game once and keeps the picture; the address carries the size
 * and block count, so it is read again only when those change. One that does not come (the game is not connected, the
 * file cannot be read) stays blank: View says why. Give it a key that changes with each list, so it is asked for again.
 */
function Thumb({ src, onClick }: { src: string; onClick: () => void }) {
  const [broken, setBroken] = useState(false)
  return (
    <img
      className="draft-thumb w-14 h-10 object-contain rounded-sm cursor-pointer flex-none"
      alt=""
      loading="lazy"
      src={src}
      style={broken ? { visibility: 'hidden' } : undefined}
      onClick={onClick}
      onError={() => setBroken(true)}
    />
  )
}

function BlueprintRow({
  b,
  seq,
  current,
  open,
  onList,
}: {
  b: BlueprintEntry
  seq: number
  current: boolean
  open: (name: string) => Promise<void>
  onList: (next: BlueprintList) => void
}) {
  const { _ } = useTranslation()
  const [opening, setOpening] = useState(false)
  const [materials, setMaterials] = useState<Materials | null>(null)
  const size = b.error === undefined ? b.size : undefined
  const view = async () => {
    setOpening(true)
    await open(b.name)
    setOpening(false)
  }
  const loadMaterials = async () => {
    try {
      setMaterials({ data: await api<BlueprintRead>('GET', `/blueprints/read?name=${encodeURIComponent(b.name)}&draft=0&cells=0`) })
    } catch (e) {
      setMaterials({
        error:
          e instanceof ApiError && e.status === 404
            ? _('This version of the brain cannot read the contents of a schematic yet.')
            : _('Could not read this schematic: {{message}}', { message: errorMessage(e) }),
      })
    }
  }
  // Ones the game reads in one go and that fit the viewer get a thumbnail; the rest are read only on View
  const cells = size ? size.x * size.y * size.z : 0
  const big = size !== undefined && cells > READ_MAX
  const wide = size !== undefined && !big && Math.max(size.x, size.z) > MAX_SIDE
  const stamp = `${sizeText(size)}-${b.blocks}`
  return (
    <li className={`wrap flex-wrap items-center ${current ? 'current' : ''}`}>
      {size && !big && !wide ? (
        <Thumb
          key={seq}
          src={apiUrl(`/blueprints/picture?${new URLSearchParams({ name: b.name, plain: '1', size: '96', t: stamp })}`)}
          onClick={() => {
            void view()
          }}
        />
      ) : (
        <span className="draft-thumb w-14 h-10 object-contain rounded-sm cursor-pointer flex-none" />
      )}
      <div className="grow">
        <span className="mono">{b.name}</span>
        {size ? null : <div className="error">{_('Cannot be read: {{reason}}', { reason: b.error ?? _('the game side gave no size') })}</div>}
      </div>
      {big ? (
        <span className="hint" title={_('{{cells}} cells; the game reads at most {{readMax}} at a time', { cells: num(cells), readMax: num(READ_MAX) })}>
          {_('Large schematic, read only when you click "View"')}
        </span>
      ) : null}
      {wide ? <span className="hint">{_('Wider than {{maxSide}} cells; click "View" to see it part by part', { maxSide: MAX_SIDE })}</span> : null}
      {size ? (
        <span className="muted" title={_('East–west (x) × height (y) × north–south (z)')}>
          {b.blocks === 1 ? _('{{size}}, 1 block', { size: sizeText(size) }) : _('{{size}}, {{n}} blocks', { size: sizeText(size), n: num(b.blocks) })}
        </span>
      ) : (
        <Badge text={_('Unreadable')} tone="bad" />
      )}
      {size ? (
        <button
          type="button"
          className="small"
          disabled={opening}
          onClick={() => {
            void view()
          }}
        >
          {_('View')}
        </button>
      ) : null}
      {size ? (
        <ActButton
          className="small"
          run={() => {
            if (materials === null) return loadMaterials()
            setMaterials(null)
            return undefined
          }}
        >
          {materials !== null && 'data' in materials ? _('Hide materials') : _('View materials')}
        </ActButton>
      ) : null}
      <ActButton
        className="small danger"
        run={() =>
          confirm(_('Delete the schematic "{{name}}" from the game server?', { name: b.name }))
            ? api<BlueprintList>('DELETE', '/blueprints', { name: b.name })
            : undefined
        }
        ok={_('Deleted {{name}}', { name: b.name })}
        after={(next) => {
          if (next) onList(next)
        }}
      >
        {_('Delete')}
      </ActButton>
      <div className="field-wide">
        {materials === null ? null : 'error' in materials ? <p className="error">{materials.error}</p> : <MaterialList data={materials.data} />}
      </div>
    </li>
  )
}

/** Uploading a .schematic. The game side decides whether the file is a usable schematic; what it says stays on the form. */
function UploadForm({ list, maxBytes, onSaved }: { list: BlueprintEntry[]; maxBytes: number; onSaved: (next: BlueprintUpload, name: string) => void }) {
  const { _ } = useTranslation()
  const file = useRef<HTMLInputElement>(null)
  const [name, setName] = useState('')
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null)
  const [ready, setReady] = useState(false)

  const chose = () => {
    const chosen = file.current?.files?.[0]
    if (!chosen) {
      setNote(null)
      setReady(false)
      return
    }
    setName(chosen.name.replace(/\.schematic$/i, ''))
    const problem =
      chosen.size === 0
        ? _('This file is empty.')
        : chosen.size > maxBytes
          ? _('This file is {{size}}; a schematic can be at most {{max}}.', { size: fileSize(chosen.size), max: fileSize(maxBytes) })
          : ''
    setNote({ text: problem || _('{{name}}, {{size}}.', { name: chosen.name, size: fileSize(chosen.size) }), bad: problem !== '' })
    setReady(problem === '')
  }

  const submit = async (ev: SyntheticEvent<HTMLFormElement>) => {
    ev.preventDefault()
    const chosen = file.current?.files?.[0]
    const wanted = name.trim()
    if (!chosen || !wanted) {
      toast(_('First choose a .schematic file and give it a name'), true)
      return
    }
    if (
      list.some((b) => b.name === wanted) &&
      !confirm(_('The server already has a schematic called "{{name}}". Overwrite it with this file?', { name: wanted }))
    )
      return
    setReady(false)
    try {
      const next = await api<BlueprintUpload>('POST', '/blueprints', { name: wanted, data: await fileToBase64(chosen) })
      const saved = next.saved ?? {}
      const what = saved.name ?? wanted
      toast(
        !saved.size
          ? _('Uploaded {{name}}', { name: what })
          : saved.blocks === 1
            ? _('Uploaded {{name}} ({{size}}, 1 block)', { name: what, size: sizeText(saved.size) })
            : _('Uploaded {{name}} ({{size}}, {{n}} blocks)', { name: what, size: sizeText(saved.size), n: num(saved.blocks) }),
      )
      onSaved(next, what)
    } catch (e) {
      // A file that is not a usable schematic: why stays on the form, not in a passing notice
      setNote({ text: _('Upload failed: {{message}}', { message: errorMessage(e) }), bad: true })
      setReady(true)
    }
  }

  return (
    <form
      className="card"
      onSubmit={(ev) => {
        void submit(ev)
      }}
    >
      <h2>{_('Upload a schematic')}</h2>
      <p className="muted">
        {_(
          'A .schematic file exported by Schematica, at most {{max}}. Once it is uploaded, it can build from it; one with the same name as an existing schematic overwrites it.',
          { max: fileSize(maxBytes) },
        )}
      </p>
      <div className="fields">
        <div>
          <label htmlFor="bp-file">{_('File')}</label>
          <input ref={file} id="bp-file" type="file" accept=".schematic" onChange={chose} />
          <p className={note?.bad ? 'error' : 'hint'}>{note ? note.text : _('No file chosen yet.')}</p>
        </div>
        <Field label={_('Schematic name')} htmlFor="bp-name" hint={_('You and it both refer to the schematic by this name.')}>
          <input
            id="bp-name"
            type="text"
            maxLength={80}
            placeholder={_('Filled in when you choose a file; you can change it')}
            spellCheck={false}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
      </div>
      <div className="row">
        <button type="submit" className="primary" disabled={!ready}>
          {_('Upload')}
        </button>
      </div>
    </form>
  )
}

/** A View that could not read the schematic: why stays where the viewer would be (not in a passing notice), with a retry. */
interface Failure {
  name: string
  part: Part
  message: string
  /** The list it was shown under: a new list clears it. */
  seq: number
  /** Counts failures, so each one scrolls into sight. */
  n: number
}

export function BlueprintsPane({ active, visit, viewer }: PaneProps) {
  const { _ } = useTranslation()
  const blueprints = usePaneList<BlueprintList>('/blueprints', active, visit)
  const { viewing, show, drop } = viewer
  const [failure, setFailure] = useState<Failure | null>(null)
  const failures = useRef(0)
  // Each upload starts a fresh form
  const [forms, setForms] = useState(0)
  const list = blueprints.data?.blueprints

  // The schematic being viewed is gone: close the viewer. The list did not load: close it too.
  useEffect(() => {
    if (list) drop('blueprint', new Set(list.map((b) => b.name)))
  }, [list, drop])
  useEffect(() => {
    if (blueprints.failed) drop('blueprint')
  }, [blueprints.failed, drop])

  const { seq } = blueprints
  // The list as it is when a read finishes (it may have changed while the game was being asked)
  const shownList = useRef({ seq, has: false })
  useEffect(() => {
    shownList.current = { seq, has: blueprints.data !== undefined && blueprints.failed === undefined }
  })
  /** Opens a schematic: the brain reads it from the game now (a large one in several reads). part: where the part to view starts. */
  const open = async (name: string, part: Part = {}): Promise<void> => {
    try {
      const data = await api<BlueprintView>('GET', `/blueprints/view?${new URLSearchParams({ name, ...part })}`)
      setFailure(null)
      show({ kind: 'blueprint', data })
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return
      drop('blueprint')
      failures.current += 1
      const now = shownList.current
      if (now.has) setFailure({ name, part, message: blueprintProblem(e), seq: now.seq, n: failures.current })
      else toast(blueprintProblem(e), true)
    }
  }

  // Schematics are on the game server: without the game there is no list, and why stays on the page
  if (blueprints.failed) {
    return (
      <div className="card">
        <LoadError message={_('Could not get the list of schematics: {{message}}', { message: blueprints.failed.message })} retry={blueprints.reload} />
        <p className="hint">
          {_(
            'Schematics are stored on the game server, so viewing and uploading them needs a game connection. Drafts and images are on the brain side and do not.',
          )}
        </p>
      </div>
    )
  }
  if (!blueprints.data) return <p className="muted loading">{_('Loading…')}</p>
  const data = blueprints.data
  const items = list ?? []
  const shown = viewing?.kind === 'blueprint' && items.some((b) => b.name === viewing.data.name) ? viewing : null
  const failed = failure !== null && failure.seq === seq ? failure : null

  return (
    <div className="stack">
      <div className="card">
        <h2>{_('Schematics on the server ({{n}})', { n: items.length })}</h2>
        {items.length === 0 ? (
          <Empty title={_('No schematics yet')} hint={_('Upload a .schematic file below, or publish one of its drafts here.')} />
        ) : (
          <ul className="plain">
            {items.map((b) => (
              <BlueprintRow
                key={`${b.name}\n${sizeText(b.size)}-${b.blocks ?? ''}`}
                b={b}
                seq={seq}
                current={shown?.data.name === b.name}
                open={open}
                onList={blueprints.set}
              />
            ))}
          </ul>
        )}
        <p className="hint">
          {data.folder
            ? _(
                'Sizes are east–west (x) × height (y) × north–south (z). When you click "View", the brain reads the schematic from the game, for the 3D view you can rotate and the sketches it draws (with view_draft it sees a schematic as this kind of picture too). The files are in {{folder}} on the game server; you can also put them there directly, with no restart. It builds without rotating or mirroring.',
                { folder: data.folder },
              )
            : _(
                'Sizes are east–west (x) × height (y) × north–south (z). When you click "View", the brain reads the schematic from the game, for the 3D view you can rotate and the sketches it draws (with view_draft it sees a schematic as this kind of picture too). It builds without rotating or mirroring.',
              )}
        </p>
      </div>
      <ViewerBox id="bp-viewer" opened={shown ? `view ${shown.session}` : failed ? `failure ${failed.n}` : null}>
        {shown ? (
          <ViewerCard key={shown.session} v={shown} onSettings={viewer.change} onClose={viewer.close} reopen={(part) => open(shown.data.name, part)} />
        ) : failed ? (
          <div className="card">
            <h2>{_('Schematic: {{name}}', { name: failed.name })}</h2>
            {/* LoadError's markup, with a retry that is busy while it reads */}
            <div className="empty bad">
              <p className="font-semibold mt-0 mb-1 in-[.empty.bad]:text-bad">{failed.message}</p>
              <ActButton className="small" run={() => open(failed.name, failed.part)}>
                {_('Retry')}
              </ActButton>
            </div>
          </div>
        ) : null}
      </ViewerBox>
      <UploadForm
        key={forms}
        list={items}
        maxBytes={data.maxBytes ?? 2 * 1024 * 1024}
        onSaved={(next, name) => {
          blueprints.set(next)
          setForms((n) => n + 1)
          // The one being viewed was replaced: read it again rather than keep showing the old one
          if (viewing?.kind === 'blueprint' && viewing.data.name === name) void open(name)
        }}
      />
    </div>
  )
}
