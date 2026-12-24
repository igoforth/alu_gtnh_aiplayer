'use client'

// The viewer drafts and schematics share: the 3D preview you can drag to turn (components/viewer3d.tsx) and the four
// sketches the brain draws, which are what it sees itself with view_draft. One thing is viewed at a time, in the box
// under its own list; opening a draft closes a schematic's viewer and the other way round.

import { Fragment, type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { ActButton } from '@/components/ui'
import { type Scene, Viewer3D } from '@/components/viewer3d'
import { N_, useTranslation } from '@/i18n'
import { apiUrl } from '@/lib/bot'
import { api } from '@/lib/api'
import { num, when } from '@/lib/format'
import { byHandText, kindsText, modelProblem, rgb } from './text'
import type { BlueprintView, Box, DraftView, RGB } from './types'

export type ViewId = '3d' | 'iso' | 'top' | 'side' | 'layer'
export type SideId = 'south' | 'west' | 'north' | 'east'

const VIEWS: Record<ViewId, string> = {
  '3d': N_('3D (drag to rotate)'),
  iso: N_('Isometric'),
  top: N_('Top view'),
  side: N_('Elevation'),
  layer: N_('Layer by layer'),
}
const VIEW_IDS = Object.keys(VIEWS) as ViewId[]
const ISO_CORNERS = [
  { from: 'southeast', label: N_('From the southeast corner: the south side is on the left, the east side on the right') },
  { from: 'southwest', label: N_('From the southwest corner: the west side is on the left, the south side on the right') },
  { from: 'northwest', label: N_('From the northwest corner: the north side is on the left, the west side on the right') },
  { from: 'northeast', label: N_('From the northeast corner: the east side is on the left, the north side on the right') },
] as const
const SIDE_VIEWS: Record<SideId, string> = {
  south: N_('From the south (facing north)'),
  west: N_('From the west (facing east)'),
  north: N_('From the north (facing south)'),
  east: N_('From the east (facing west)'),
}
const SIDE_IDS = Object.keys(SIDE_VIEWS) as SideId[]

/** What is being viewed: a draft (on the brain's side) or a schematic (on the game server), as its /view answered. */
export type Viewed = { kind: 'draft'; data: DraftView } | { kind: 'blueprint'; data: BlueprintView }

/** How it is being viewed: which picture, from which corner or side, which layer. Opening the same one again keeps it. */
export interface ViewSettings {
  view: ViewId
  corner: number
  side: SideId
  layer: number
}

/** session counts openings: each one starts afresh (the 3D data is fetched again). */
export type Viewing = Viewed & ViewSettings & { session: number }

/** Where a schematic part starts (x1, z1), for one too wide to view at once. */
export type Part = Record<string, string>

/** The layers there are: a draft's go from 0 to its height − 1, a schematic's are those of the part being viewed. */
export function layersOf(v: Viewed): [number, number] {
  return v.kind === 'draft' ? [0, v.data.size.y - 1] : [v.data.box?.y1 ?? 0, v.data.box?.y2 ?? v.data.size.y - 1]
}

/** A draft's picture, drawn by the brain. The address carries when it was saved, so a re-saved draft is drawn again. */
export function draftPictureUrl(draft: { name: string; savedAt?: number }, params: Record<string, string>): string {
  return apiUrl(`/drafts/picture?${new URLSearchParams({ name: draft.name, t: String(draft.savedAt ?? 0), ...params })}`)
}

/** The part of a schematic being viewed: the pictures and the 3D data are asked for that box. */
const boxParams = (box: Box | undefined): Record<string, string> =>
  box ? { x1: String(box.x1), x2: String(box.x2), y1: String(box.y1), y2: String(box.y2), z1: String(box.z1), z2: String(box.z2) } : {}

function pictureUrl(v: Viewed, params: Record<string, string>): string {
  if (v.kind === 'draft') return draftPictureUrl(v.data, params)
  const d = v.data
  return apiUrl(`/blueprints/picture?${new URLSearchParams({ name: d.name, ...(d.version ? { v: d.version } : {}), ...boxParams(d.box), ...params })}`)
}

function modelPath(v: Viewed): string {
  if (v.kind === 'draft') return `/drafts/model?name=${encodeURIComponent(v.data.name)}`
  return `/blueprints/model?${new URLSearchParams({ name: v.data.name, v: v.data.version ?? '', ...boxParams(v.data.box) })}`
}

/** Opening something: the same one opened again keeps how it was viewed (its layer kept within its layers). */
function viewingOf(prev: Viewing | null, next: Viewed, session: number): Viewing {
  const keep = prev?.kind === next.kind && prev.data.name === next.data.name ? prev : null
  const [lowest, highest] = layersOf(next)
  const settings: ViewSettings = {
    view: keep?.view ?? '3d',
    corner: keep?.corner ?? 0,
    side: keep?.side ?? 'south',
    layer: Math.max(lowest, Math.min(highest, keep?.layer ?? lowest)),
  }
  return { ...next, ...settings, session }
}

export interface ViewerState {
  viewing: Viewing | null
  /** Shows what was just opened. */
  show: (viewed: Viewed) => void
  change: (settings: Partial<ViewSettings>) => void
  close: () => void
  /** Closes the viewer if it shows this kind of thing, unless its name is among `names` (the list it is still in). */
  drop: (kind: Viewed['kind'], names?: ReadonlySet<string>) => void
}

/** The page's one viewer. It goes with the page: leaving the page closes it. */
export function useViewerState(): ViewerState {
  const [viewing, setViewing] = useState<Viewing | null>(null)
  const sessions = useRef(0)
  const show = useCallback((viewed: Viewed) => {
    sessions.current += 1
    const session = sessions.current
    setViewing((prev) => viewingOf(prev, viewed, session))
  }, [])
  const change = useCallback((settings: Partial<ViewSettings>) => setViewing((v) => (v ? { ...v, ...settings } : v)), [])
  const close = useCallback(() => setViewing(null), [])
  const drop = useCallback(
    (kind: Viewed['kind'], names?: ReadonlySet<string>) => setViewing((v) => (v?.kind === kind && !names?.has(v.data.name) ? null : v)),
    [],
  )
  return { viewing, show, change, close, drop }
}

/** Where the viewer opens, under its list. It is scrolled into sight each time `opened` changes to something new. */
export function ViewerBox({ id, opened, children }: { id: string; opened: string | null; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (opened !== null) ref.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
  }, [opened])
  return (
    <div id={id} ref={ref}>
      {children}
    </div>
  )
}

/**
 * A translated phrase with elements in it: the text around each {{name}} goes in a muted span, and nodes[name] in its
 * place. Leave those placeholders out of the vars, so they reach here as written.
 */
export function phrase(text: string, nodes: Record<string, ReactNode>): ReactNode[] {
  return text.split(/\{\{(\w+)\}\}/).map((part, n) =>
    n % 2 === 1 ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one sentence, in order
      <Fragment key={n}>{nodes[part]}</Fragment>
    ) : part ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one sentence, in order
      <span key={n} className="muted">
        {part}
      </span>
    ) : null,
  )
}

function Swatch({ color, title }: { color: RGB; title: string }) {
  return (
    <span
      className="size-2.75 inline-block rounded-[2px] border border-line-strong [vertical-align:-1px]"
      title={title}
      style={{ backgroundColor: rgb(color) }}
    />
  )
}

/** Blocks it leaves for people to place: how many kinds, and why (in each block's tooltip). */
export function ByHandHint({ n }: { n: number }) {
  return n === 0 ? null : <p className="hint">{byHandText(n)}</p>
}

/** A schematic too big to view at once, viewed one part at a time: which part this is, and choosing another. */
function PartChooser({ data, reopen }: { data: BlueprintView; reopen: (part: Part) => Promise<void> }) {
  const { _ } = useTranslation()
  const { box, size, maxSide } = data
  const x = useRef<HTMLInputElement>(null)
  const z = useRef<HTMLInputElement>(null)
  const start = (axis: 'x' | 'z') => (
    <input
      ref={axis === 'x' ? x : z}
      type="number"
      min={0}
      max={size[axis] - 1}
      step={1}
      defaultValue={axis === 'x' ? box.x1 : box.z1}
      aria-label={_('First {{axis}} cell', { axis })}
      className="w-24"
    />
  )
  const from = (input: HTMLInputElement | null) => String(Math.max(0, Number(input?.value) || 0))
  return (
    <div className="notice">
      <p>
        {_(
          'This schematic is {{x}} cells east–west and {{z}} cells north–south, and at most {{maxSide}} per side can be viewed at once. This is the part x {{x1}}–{{x2}}, y {{y1}}–{{y2}}, z {{z1}}–{{z2}} (counted from 0 at the lowest corner of the schematic). The blocks and counts below are for this part only.',
          { x: size.x, z: size.z, maxSide, x1: box.x1, x2: box.x2, y1: box.y1, y2: box.y2, z1: box.z1, z2: box.z2 },
        )}
      </p>
      <div className="row">
        {phrase(_('Another part: from x {{x}}, z {{z}}, {{maxSide}} cells east and south', { maxSide }), { x: start('x'), z: start('z') })}
        <ActButton className="small" run={() => reopen({ x1: from(x.current), z1: from(z.current) })}>
          {_('View this part')}
        </ActButton>
      </div>
    </div>
  )
}

/** The layer slider: dragging moves the words, letting go draws that layer (one picture per layer). */
function LayerSlider({
  min,
  max,
  value,
  label,
  onInput,
  onCommit,
}: {
  min: number
  max: number
  value: number
  label: string
  onInput: (layer: number) => void
  onCommit: (layer: number) => void
}) {
  const ref = useRef<HTMLInputElement>(null)
  // React's onChange is the input event; letting go is the native change event
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const commit = () => onCommit(Number(el.value))
    el.addEventListener('change', commit)
    return () => el.removeEventListener('change', commit)
  }, [onCommit])
  return <input ref={ref} type="range" min={min} max={max} step={1} value={value} aria-label={label} onChange={(e) => onInput(Number(e.target.value))} />
}

export interface ViewerProps {
  v: Viewing
  onSettings: (settings: Partial<ViewSettings>) => void
  onClose: () => void
  /** Schematics: read it, or another part of it, from the game again. */
  reopen?: ((part: Part) => Promise<void>) | undefined
}

/** The viewer's card. Give it key={v.session}: each opening starts with no 3D data and no failed picture. */
export function ViewerCard({ v, onSettings, onClose, reopen }: ViewerProps) {
  const { _, t } = useTranslation()
  const { data } = v
  const size = data.size
  const blueprint = v.kind === 'blueprint' ? v.data : null
  const [lowest, highest] = layersOf(v)
  const title = v.kind === 'draft' ? _('Draft: {{name}}', { name: data.name }) : _('Schematic: {{name}}', { name: data.name })

  // The 3D data is fetched once per opening: switching to a sketch and back does not fetch it again
  const [model, setModel] = useState<Scene | null>(null)
  const [modelError, setModelError] = useState<string | null>(null)
  const want3d = v.view === '3d'
  const path = modelPath(v)
  const { kind } = v
  useEffect(() => {
    if (!want3d || model !== null || modelError !== null) return
    let live = true
    api<Scene>('GET', path).then(
      (scene) => {
        if (live) setModel(scene)
      },
      (e: unknown) => {
        if (live) setModelError(modelProblem(kind, e))
      },
    )
    return () => {
      live = false
    }
  }, [want3d, model, modelError, path, kind])

  // The sketch: the brain draws it, so another view is another address. The layer drawn changes when the slider is let go.
  const [drawnLayer, setDrawnLayer] = useState(v.layer)
  const [failed, setFailed] = useState<string | null>(null)
  const corner = ISO_CORNERS[v.corner] ?? ISO_CORNERS[0]
  const params: Record<string, string> | null =
    v.view === '3d'
      ? null
      : v.view === 'iso'
        ? { view: 'iso', from: corner.from }
        : v.view === 'side'
          ? { view: 'side', from: v.side }
          : v.view === 'layer'
            ? { view: 'layer', layer: String(drawnLayer) }
            : { view: 'top' }
  const src = params ? pictureUrl(v, params) : undefined
  // A reason that arrives after the picture changed again belongs to the old one
  const shownSrc = useRef(src)
  useEffect(() => {
    shownSrc.current = src
  }, [src])

  // The picture did not come: ask why (not connected to the game, the schematic is gone…) and say so
  const explainFailure = async (at: string) => {
    setFailed(_('This picture could not be drawn; try another view or reload the page.'))
    try {
      const res = await fetch(at, { credentials: 'same-origin' })
      const why = ((await res.json().catch(() => null)) as { error?: { message?: string } } | null)?.error?.message
      if (why && shownSrc.current === at) setFailed(_('This picture could not be drawn: {{reason}}', { reason: why }))
    } catch {
      /* the brain cannot be reached: the sentence above says enough */
    }
  }

  const changeView = (view: ViewId) => {
    // Another view starts clean: no failed picture, a 3D preview that failed is tried again, the layer slider's layer drawn
    setFailed(null)
    setModelError(null)
    setDrawnLayer(v.layer)
    onSettings({ view })
  }
  const commitLayer = useCallback((layer: number) => setDrawnLayer(layer), [])

  let controls: ReactNode
  if (v.view === '3d') {
    controls = (
      <span className="muted">
        {_('Uses the game textures (for blocks that have them). The other views are sketches the brain draws, which is what it sees itself.')}
      </span>
    )
  } else if (v.view === 'iso') {
    controls = (
      <>
        <button type="button" className="small" onClick={() => onSettings({ corner: (v.corner + 1) % ISO_CORNERS.length })}>
          {_('Rotate')}
        </button>
        <span className="muted">{t(corner.label)}</span>
      </>
    )
  } else if (v.view === 'side') {
    controls = (
      <>
        <select aria-label={_('Which side to view from')} value={v.side} onChange={(e) => onSettings({ side: e.target.value as SideId })}>
          {SIDE_IDS.map((key) => (
            <option key={key} value={key}>
              {t(SIDE_VIEWS[key])}
            </option>
          ))}
        </select>
        <span className="muted">{_('Farther parts are darker.')}</span>
      </>
    )
  } else if (v.view === 'layer') {
    const vars = { layer: v.layer - lowest + 1, layers: highest - lowest + 1 }
    controls = (
      <>
        <LayerSlider
          min={lowest}
          max={highest}
          value={v.layer}
          label={_('Which layer to view')}
          onInput={(layer) => onSettings({ layer })}
          onCommit={commitLayer}
        />
        <span className="muted">
          {lowest > 0
            ? _('Layer {{layer}} of {{layers}} (counting from the bottom; y={{y}} in the schematic). North is up, south down, west left, east right.', {
                ...vars,
                y: v.layer,
              })
            : _('Layer {{layer}} of {{layers}} (counting from the bottom). North is up, south down, west left, east right.', vars)}
        </span>
      </>
    )
  } else {
    controls = <span className="muted">{_('From straight above: north is up, south down, west left, east right; higher places are brighter.')}</span>
  }

  const materials = [...data.kinds].sort((a, b) => b.count - a.count)
  const unknown = materials.filter((k) => !k.colorKnown).length
  const byHand = materials.filter((k) => k.byHand).length
  const facts =
    data.blocks === 1
      ? _('{{x}} east–west × {{y}} high × {{z}} north–south, 1 block', { x: size.x, y: size.y, z: size.z })
      : _('{{x}} east–west × {{y}} high × {{z}} north–south, {{n}} blocks', { x: size.x, y: size.y, z: size.z, n: num(data.blocks) })
  let about: string
  if (v.kind === 'draft') {
    about = _('{{facts}}, {{kinds}}. Saved {{when}}.', { facts, kinds: kindsText(v.data.kinds.length), when: when(v.data.savedAt) })
  } else {
    const d = v.data
    const onServer = _('{{facts}}, {{kinds}}. On the game server; read from the game when opened.', {
      facts,
      kinds: kindsText((d.materials ?? d.kinds).length),
    })
    about =
      d.reads > 1
        ? _('{{about}} The whole schematic is {{cells}} cells; the game gives at most {{readMax}} at a time, so it was read in {{reads}} passes.', {
            about: onServer,
            cells: num(d.cells),
            readMax: num(d.readMax),
            reads: d.reads,
          })
        : onServer
  }
  const program = v.kind === 'draft' ? v.data.program : null

  return (
    <div className="card">
      <div className="row">
        <h2 className="fill">{title}</h2>
        {blueprint && reopen ? (
          <ActButton
            className="small quiet"
            title={_('Read it again when the schematic has changed in the game')}
            run={() => reopen(blueprint.part ? { x1: String(blueprint.box.x1), z1: String(blueprint.box.z1) } : {})}
          >
            {_('Read again')}
          </ActButton>
        ) : null}
        <button type="button" className="small quiet" onClick={onClose}>
          {_('Close')}
        </button>
      </div>
      <p className="muted">{about}</p>
      {blueprint?.part && reopen ? <PartChooser data={blueprint} reopen={reopen} /> : null}
      <div className="row">
        <select aria-label={_('How to view')} value={v.view} onChange={(e) => changeView(e.target.value as ViewId)}>
          {VIEW_IDS.map((key) => (
            <option key={key} value={key}>
              {t(VIEWS[key])}
            </option>
          ))}
        </select>
        {controls}
      </div>
      {want3d && model !== null ? <Viewer3D scene={model} /> : <div>{want3d && modelError !== null ? <p className="error">{modelError}</p> : null}</div>}
      <img
        className="draft-picture block max-w-full h-auto mt-2 border border-line rounded-md"
        alt={_('Picture of {{title}}', { title })}
        hidden={want3d}
        src={src}
        onLoad={() => setFailed(null)}
        onError={() => {
          if (src !== undefined) void explainFailure(src)
        }}
      />
      <p className="error" hidden={failed === null}>
        {failed}
      </p>
      {want3d ? null : (
        <p className="hint">
          {_(
            'This is a sketch drawn by block color, not how it looks in the game: no textures, and stairs, fences and the like are just drawn smaller. It sees this kind of picture too (when its model can see images).',
          )}
        </p>
      )}
      <h4>{blueprint?.part ? _('Blocks in this part') : _('Materials needed')}</h4>
      <div className="items">
        {materials.map((k) => (
          <span
            key={k.key}
            className={`item bg-raised rounded-sm py-0.25 px-1.75 text-sm [&.by-hand]:[outline:1px_dashed_#6a531d] ${k.byHand ? 'by-hand' : ''}`}
            title={k.byHand ? _('{{block}}\nIt does not place this; left for people: {{reason}}', { block: k.key, reason: k.byHand }) : k.key}
          >
            <Swatch color={k.color} title={k.colorKnown ? '' : _('This block is not in the color table; the color only tells it apart')} />
            {` ${k.name ?? k.key} × ${num(k.count)}`}
            {k.byHand ? <span className="warn">{` ${_('Place by hand')}`}</span> : null}
          </span>
        ))}
      </div>
      <ByHandHint n={byHand} />
      {unknown > 0 ? (
        <p className="hint">
          {unknown === 1
            ? _('1 kind of block is not in the color table; its color in the picture only tells it apart and is not its real color.')
            : _(
                '{{n}} kinds of block are not in the color table; the colors given to them in the picture only tell them apart and are not their real colors.',
                {
                  n: unknown,
                },
              )}
        </p>
      ) : null}
      {program ? (
        <details className="fold">
          <summary>{_('The program that generated it')}</summary>
          <pre className="code">{program}</pre>
        </details>
      ) : null}
    </div>
  )
}
