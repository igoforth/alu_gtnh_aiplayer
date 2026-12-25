'use client'

// "Knowledge → Base methods": the records of how this base makes things, where things are and how its parts are arranged
// (GET/PUT/DELETE /api/methods), kept per world. The owner teaches it here: which method a class of parts uses, what is
// taken ready-made instead of being made, which of two methods to use when they cost the same, which recipe a thing
// uses, which methods come first when nothing more specific applies, what a machine is dedicated to, the named
// locations and the setups. What it decided itself is here too, marked as set by itself. Each kind is listed
// apart; a kind the backend adds later is still listed (from the line the backend gives) even though this page does not
// know it. A wrong entry (a method name it does not know, a recipe that does not make that thing) is rejected by the
// backend, and its words are shown under the form as they are.

import { Fragment, type InputHTMLAttributes, type ReactNode, type SubmitEvent, useEffect, useRef, useState } from 'react'
import { ActButton, Badge, Empty, LoadError, Segmented } from '@/components/ui'
import { N_, _, t, useTranslation } from '@/i18n'
import { api } from '@/lib/api'
import { dateTime, when } from '@/lib/format'
import { createStore } from '@/lib/store'
import { Loading, WorldNote, messageOf, sessionLost } from './common'

interface Pos {
  x: number
  y: number
  z: number
}

/** One entry, of any kind: the fields of the kinds this page knows, all optional, since the backend may add kinds. */
interface MethodEntry {
  key: string
  kind: string
  by?: string
  at?: number
  why?: string
  /** The line the model sees for it (the only thing shown for a kind this page does not know). */
  line?: string
  /** Whether what it mentions is gone from the current recipe book or item table (absent without a recipe book). */
  stale?: boolean
  /** A specific thing's recipe number now (null: it no longer matches one). */
  recipeNow?: number | null
  prefix?: string
  material?: string
  way?: string
  from?: string
  match?: string
  text?: string
  meta?: number
  name?: string
  use?: string
  over?: string
  noTools?: boolean
  thing?: string
  recipe?: { ref: number; way?: string; wayName?: string; text?: string; out?: [string, number][] }
  ways?: string[]
  x?: number
  y?: number
  z?: number
  dim?: number
  does?: string
  feed?: Pos
  collect?: Pos
  keep?: string
  /** A location: the opposite corner when it is an area, and one line on what is there. */
  to?: Pos
  what?: string
}

interface MethodsAnswer {
  available: boolean
  entries?: MethodEntry[]
}

/** What people call an ore dictionary prefix (the GregTech item name without its material). */
const PREFIX_NAMES: Record<string, string> = {
  ingot: N_('Ingot'),
  ingotHot: N_('Hot ingot'),
  plate: N_('Plate'),
  plateDouble: N_('Double plate'),
  plateTriple: N_('Triple plate'),
  plateDense: N_('Dense plate'),
  plateSuperdense: N_('Superdense plate'),
  stick: N_('Rod'),
  stickLong: N_('Long rod'),
  screw: N_('Screw'),
  bolt: N_('Bolt'),
  ring: N_('Ring'),
  round: N_('Round'),
  rotor: N_('Rotor'),
  gearGt: N_('Gear'),
  gearGtSmall: N_('Small gear'),
  spring: N_('Spring'),
  springSmall: N_('Small spring'),
  foil: N_('Foil'),
  wireFine: N_('Fine wire'),
  wireGt01: N_('1x wire'),
  wireGt02: N_('2x wire'),
  cableGt01: N_('1x cable'),
  dust: N_('Dust'),
  dustSmall: N_('Small pile of dust'),
  dustTiny: N_('Tiny pile of dust'),
  nugget: N_('Nugget'),
  block: N_('Storage block'),
  gem: N_('Gem'),
  lens: N_('Lens'),
  frameGt: N_('Frame box'),
  pipeTiny: N_('Tiny pipe'),
  pipeSmall: N_('Small pipe'),
  pipeMedium: N_('Pipe'),
  pipeLarge: N_('Large pipe'),
  itemCasing: N_('Casing'),
  turbineBlade: N_('Turbine blade'),
}
const prefixLabel = (prefix: string | undefined): string => {
  const key = PREFIX_NAMES[prefix ?? '']
  return key ? t(key) : (prefix ?? '')
}

/** Recipe page names for the form's examples, as the game has them in the viewer's language. */
const WAYS = { plateBender: N_('Bending Machine'), lathe: N_('Lathe'), shaped: N_('Shaped Crafting'), assembler: N_('Assembler') }
const wayExamples = (): string[] => [WAYS.plateBender, WAYS.lathe, WAYS.shaped].map((way) => t(way))

/**
 * A translated phrase with elements in it: the text around each {{name}} goes in a muted span, and nodes[name] in its
 * place. Leave those placeholders out of the vars, so they reach here as written.
 */
function phrase(text: string, nodes: Record<string, ReactNode>): ReactNode[] {
  return text.split(/\{\{(\w+)\}\}/).map((part, n) =>
    n % 2 === 1 ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one sentence, in its order
      <Fragment key={n}>{nodes[part]}</Fragment>
    ) : part ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one sentence, in its order
      <span key={n} className="muted">
        {part}
      </span>
    ) : null,
  )
}

interface Kind {
  kind: string
  title: string
  hint: string
  /** A kind the backend has and this page does not know: listed as given, and it can only be removed. */
  unknown?: boolean
}

/** The kinds this page knows: title and explanation (keys, translated where shown). */
const KINDS: Kind[] = [
  {
    kind: 'part',
    title: N_('A class of parts'),
    hint: N_(
      'By ore dictionary prefix: which method this class of parts uses and which material it comes from. An entry for one material takes priority over one for the whole class.',
    ),
  },
  {
    kind: 'ready',
    title: N_('Taken ready-made'),
    hint: N_(
      'These are used as they are and not made from below: working out materials stops at them and does not expand their ingredients. It can be a class of parts (an ore dictionary prefix: ingot is every ingot), an ore dictionary name (ingotSteel), or one item.',
    ),
  },
  {
    kind: 'same',
    title: N_('When two cost the same'),
    hint: N_(
      'Which method to use when two methods make the same thing from the same materials (tools do not count as materials). It can be limited to when the one used needs no tools.',
    ),
  },
  { kind: 'order', title: N_('Overall order'), hint: N_('Which methods come first when no more specific rule applies. There is only one of these.') },
  {
    kind: 'thing',
    title: N_('Specific things'),
    hint: N_(
      'Which recipe to use for a thing. Recipe numbers change when the recipe book is re-exported, so it records what the recipe looks like and matches it back to the current number when it is used; ones that no longer match are marked stale.',
    ),
  },
  {
    kind: 'machine',
    title: N_('Machine uses'),
    hint: N_('What a machine is dedicated to, where its input and output chests are, and what about it to leave alone.'),
  },
  {
    kind: 'location',
    title: N_('Locations'),
    hint: N_(
      'A named spot in this world: its position and dimension, or two corners for an area, and one line on what is there. Recording one creates no home and no map waypoint.',
    ),
  },
  {
    kind: 'setup',
    title: N_('Setups'),
    hint: N_('How one part of the base is arranged and run: a short text naming the locations it involves, what feeds what, and the settings that matter.'),
  },
]
const KNOWN = new Set(KINDS.map((k) => k.kind))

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
const update = (patch: Partial<MethodsView>) => store.set((v) => ({ ...v, ...patch }))
/** Set when the viewer opens a form, so it takes the focus (not when it is drawn again on coming back). */
let focusForm = false

/** Loads the entries; `patch` goes in with them (closing a form once the list it changed is there). */
async function load(patch: Partial<MethodsView> = {}): Promise<void> {
  try {
    update({ data: await api<MethodsAnswer>('GET', '/methods'), failed: null, ...patch })
  } catch (e) {
    if (!sessionLost(e)) update({ failed: _('Could not load the base methods: {{message}}', { message: messageOf(e) }), ...patch })
  }
}

/**
 * Whether what this entry mentions can still be found (after the recipe book or item table was exported again): the
 * backend judges it and gives `stale`. Without a recipe book it does not judge, so look at the English line it gives
 * (a specific thing says NO LONGER IN THE RECIPE BOOK, the others [NOT FOUND ANY MORE …]).
 */
function staleOf(m: MethodEntry): boolean {
  if (typeof m.stale === 'boolean') return m.stale
  if (m.kind === 'thing' && m.recipeNow === null) return true
  return /NO LONGER IN THE RECIPE BOOK|\[NOT FOUND ANY MORE/.test(m.line ?? '')
}

/** What a stale entry can no longer find. */
const STALE_WHAT: Record<string, string> = {
  thing: N_('This recipe is no longer in the recipe book'),
  part: N_('This method is no longer in the current recipe book'),
  same: N_('One of the methods is no longer in the current recipe book'),
  order: N_('Some of the methods are no longer in the current recipe book'),
  ready: N_('It is no longer in the item table'),
}

function StaleBadge({ m }: { m: MethodEntry }) {
  const { _, t } = useTranslation()
  const what = STALE_WHAT[m.kind]
  return <Badge text={_('Stale: {{what}}', { what: what ? t(what) : _('It is no longer in the current data') })} tone="bad" />
}

/** An ore dictionary name split into prefix and material: ingotSteel → [ingot, Steel]. */
function splitOre(ore: string): [string, string] {
  const m = /^([a-z][a-zA-Z]*?)([A-Z0-9].*)$/.exec(ore)
  if (!m) return [ore, '']
  // The longest prefix in the table (plateDense is not plate + DenseSteel)
  const known = Object.keys(PREFIX_NAMES)
    .filter((p) => ore.startsWith(p) && /[A-Z0-9]/.test(ore.charAt(p.length)))
    .sort((a, b) => b.length - a.length)[0]
  return known ? [known, ore.slice(known.length)] : [m[1] ?? ore, m[2] ?? '']
}

/** The recipe number it matches now (the one recorded when that is not known). */
const recipeRefOf = (m: MethodEntry): number | undefined => (typeof m.recipeNow === 'number' ? m.recipeNow : m.recipe?.ref)

const posText = (p: Partial<Pos> | undefined): string => (p ? `(${p.x}, ${p.y}, ${p.z})` : '')

/** Where a location is: its position, or its two corners when it is an area. */
const spanText = (m: MethodEntry): string => (m.to ? _('{{from}} to {{to}}', { from: posText(m), to: posText(m.to) }) : posText(m))

/** The words of an entry that the search looks in. */
function textOf(m: MethodEntry): string {
  return [
    m.line,
    m.why,
    m.prefix && prefixLabel(m.prefix),
    m.prefix,
    m.material,
    m.way,
    m.from && prefixLabel(m.from),
    m.name,
    m.thing,
    m.text,
    m.use,
    m.over,
    m.kind === 'ready' && m.match !== 'item' ? prefixLabel(splitOre(m.text ?? '')[0]) : '',
    m.recipe?.wayName,
    m.recipe?.text,
    m.does,
    m.keep,
    m.what,
    m.to ? `${m.to.x},${m.to.y},${m.to.z}` : '',
    ...(m.ways ?? []),
    m.x !== undefined ? `${m.x},${m.y},${m.z}` : '',
  ]
    .filter(Boolean)
    .join(' ')
}

/** What the question before removing an entry says it is. */
function summaryOf(m: MethodEntry): string {
  if (m.kind === 'part') {
    return m.material
      ? _('{{part}} ({{material}}) ← {{way}}', { part: prefixLabel(m.prefix), material: m.material, way: m.way })
      : `${prefixLabel(m.prefix)} ← ${m.way}`
  }
  if (m.kind === 'ready') return _('{{what}} taken ready-made', { what: m.match === 'item' ? (m.name ?? m.text) : m.text })
  if (m.kind === 'same') {
    return m.noTools
      ? _('Same materials: use {{use}}, not {{over}} (only when {{use}} needs no tools)', { use: m.use, over: m.over })
      : _('Same materials: use {{use}}, not {{over}}', { use: m.use, over: m.over })
  }
  if (m.kind === 'order') return (m.ways ?? []).join(' › ')
  if (m.kind === 'thing') return `${m.name} ← ${m.recipe?.wayName ?? ''} ${m.recipe?.text ?? ''}`
  if (m.kind === 'machine') return _('{{machine}} {{pos}}: {{does}}', { machine: m.name ?? _('Machine'), pos: posText(m), does: m.does })
  if (m.kind === 'location') {
    return _('{{name}} {{pos}}, dimension {{dim}}: {{what}}', { name: m.name, pos: spanText(m), dim: m.dim ?? 0, what: m.what })
  }
  if (m.kind === 'setup') return `${m.name}: ${m.text ?? ''}`
  return m.line ?? m.key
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

// ── Each kind's entry ──

function PartView({ m }: { m: MethodEntry }) {
  const { _ } = useTranslation()
  return (
    <div className="m-main">
      <strong>{prefixLabel(m.prefix)}</strong>
      <span className="mono faint">{` ${m.prefix}`}</span>
      {m.material ? (
        phrase(_(', only for {{material}}'), { material: <span className="mono">{m.material}</span> })
      ) : (
        <span className="muted">{_(' (all materials)')}</span>
      )}
      <span className="arrow">{' ← '}</span>
      <span className="m-way">{m.way}</span>
      {m.from
        ? phrase(_(', from {{from}}{{prefix}}'), { from: <strong>{prefixLabel(m.from)}</strong>, prefix: <span className="mono faint">{` ${m.from}`}</span> })
        : null}
      {staleOf(m) ? (
        <>
          {' '}
          <StaleBadge m={m} />
        </>
      ) : null}
    </div>
  )
}

function OrderView({ m }: { m: MethodEntry }) {
  return (
    <div className="m-main m-order">
      {(m.ways ?? []).map((w, n) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the methods in their order; a name may come twice
        <Fragment key={n}>
          {n > 0 ? <span className="faint">{' › '}</span> : null}
          <span className="m-way">{w}</span>
        </Fragment>
      ))}
      {staleOf(m) ? <StaleBadge m={m} /> : null}
    </div>
  )
}

/** Taken ready-made: a class of parts (a prefix), an ore dictionary name, or one item. */
function ReadyView({ m }: { m: MethodEntry }) {
  const { _ } = useTranslation()
  const text = m.text ?? ''
  let what: ReactNode
  if (m.match === 'prefix') {
    what = (
      <>
        <strong>{prefixLabel(text)}</strong>
        <span className="mono faint">{` ${text}`}</span>
        <span className="muted">{_(' (the whole class)')}</span>
      </>
    )
  } else if (m.match === 'ore') {
    const [prefix, material] = splitOre(text)
    what = (
      <>
        <strong className="mono">{text}</strong>
        <span className="muted">
          {material
            ? _(' ({{part}}, material {{material}}; an ore dictionary name)', { part: prefixLabel(prefix), material })
            : _(' ({{part}}; an ore dictionary name)', { part: prefixLabel(prefix) })}
        </span>
      </>
    )
  } else {
    what = (
      <>
        <strong>{m.name ?? text}</strong>
        <span className="mono faint">{` ${text}${m.meta !== undefined ? `/${m.meta}` : _(' (any meta)')}`}</span>
      </>
    )
  }
  return (
    <div className="m-main">
      {what}
      <span className="arrow">{' → '}</span>
      <span className="m-ready">{_('taken ready-made, not made from its ingredients')}</span>
      {staleOf(m) ? (
        <>
          {' '}
          <StaleBadge m={m} />
        </>
      ) : null}
    </div>
  )
}

/** Which to use when the materials are the same: use, not over. */
function SameView({ m }: { m: MethodEntry }) {
  const { _ } = useTranslation()
  return (
    <div className="m-main">
      {phrase(_('With the same materials, use {{use}}, not {{over}}'), {
        use: <span className="m-way">{m.use}</span>,
        over: <span className="m-way over">{m.over}</span>,
      })}
      {m.noTools ? (
        <span
          className="chip"
          title={_('When the {{way}} recipe needs tools (hammers, files and the like), this does not count and the other rules apply', { way: m.use })}
        >
          {_('Only when {{way}} needs no tools', { way: m.use })}
        </span>
      ) : null}
      {staleOf(m) ? (
        <>
          {' '}
          <StaleBadge m={m} />
        </>
      ) : null}
    </div>
  )
}

function ThingView({ m }: { m: MethodEntry }) {
  const { _ } = useTranslation()
  const stale = staleOf(m)
  const r = m.recipe
  return (
    <div className="m-main">
      <strong>{m.name || m.thing}</strong>
      <span className="mono faint" title={_('How this thing is written in the record')}>{` ${m.thing}`}</span>
      <span className="arrow">{' ← '}</span>
      <span className="m-way">{r?.wayName ?? r?.way}</span>
      {stale ? (
        <StaleBadge m={m} />
      ) : (
        <span
          className="mono muted"
          title={typeof m.recipeNow === 'number' && m.recipeNow !== r?.ref ? _('It was #{{ref}} when recorded', { ref: r?.ref }) : _('Recipe number')}
        >{` #${recipeRefOf(m)}`}</span>
      )}
      <div className="m-recipe">
        {stale ? <span className="muted">{_('When recorded it was #{{ref}}: ', { ref: r?.ref })}</span> : null}
        {r?.text}
      </div>
    </div>
  )
}

function MachineView({ m }: { m: MethodEntry }) {
  const { _ } = useTranslation()
  const rows = [
    m.feed ? ([_('Fed from'), posText(m.feed)] as const) : null,
    m.collect ? ([_('Collected into'), posText(m.collect)] as const) : null,
    m.keep ? ([_('Leave alone'), m.keep] as const) : null,
  ].filter((row) => row !== null)
  return (
    <div className="m-main">
      <strong>{m.name ?? _('Machine')}</strong>
      <span className="mono muted">{` ${posText(m)}${m.dim !== undefined && m.dim !== 0 ? ` ${_('dimension {{dim}}', { dim: m.dim })}` : ''}`}</span>
      <div className="m-does">{m.does}</div>
      {rows.length > 0 ? (
        <div className="m-sub">
          {rows.map(([k, value]) => (
            <span key={k}>
              <span className="muted">{`${k} `}</span>
              {value}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** A named spot: its position (two corners for an area), its dimension, and what is there. */
function LocationView({ m }: { m: MethodEntry }) {
  const { _ } = useTranslation()
  return (
    <div className="m-main">
      <strong>{m.name}</strong>
      <span className="mono muted">{` ${spanText(m)} ${_('dimension {{dim}}', { dim: m.dim ?? 0 })}`}</span>
      <div className="m-does">{m.what}</div>
    </div>
  )
}

/** How one part of the base is arranged and run: its name and the text, with its line breaks. */
function SetupView({ m }: { m: MethodEntry }) {
  return (
    <div className="m-main">
      <strong>{m.name}</strong>
      <div className="m-does" style={{ whiteSpace: 'pre-wrap' }}>
        {m.text}
      </div>
    </div>
  )
}

const VIEWS: Record<string, (props: { m: MethodEntry }) => ReactNode> = {
  part: PartView,
  ready: ReadyView,
  same: SameView,
  order: OrderView,
  thing: ThingView,
  machine: MachineView,
  location: LocationView,
  setup: SetupView,
}

function EntryView({ m, k, editing }: { m: MethodEntry; k: Kind; editing: boolean }) {
  const { _ } = useTranslation()
  const Main = VIEWS[m.kind]
  return (
    <>
      {Main ? <Main m={m} /> : <div className="m-main mono">{m.line ?? m.key}</div>}
      <div className="m-meta">
        {m.by === 'owner' ? <Badge text={_('Set by you')} tone="ok" /> : <span className="badge self">{_('Set by itself')}</span>}
        <span className="muted" title={m.at !== undefined ? dateTime(m.at) : undefined}>
          {m.at ? when(m.at) : ''}
        </span>
        {m.why ? (
          <span className="m-why">
            <span className="muted">{_('Reason: ')}</span>
            {m.why}
          </span>
        ) : (
          <span className="faint">{_('No reason given')}</span>
        )}
      </div>
      <div className="m-actions">
        {k.unknown ? null : (
          <button type="button" className="small" disabled={editing} onClick={() => void edit(m.key)}>
            {_('Change')}
          </button>
        )}
        <ActButton
          className="small danger"
          disabled={editing}
          run={() =>
            confirm(_('Remove this entry from the base methods?\n{{summary}}', { summary: summaryOf(m) }))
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

/** A labelled field: its label (for the control with id `htmlFor`), the control, and a hint under it. */
function FieldOf({
  label,
  htmlFor,
  hint,
  wide = false,
  hidden = false,
  children,
}: {
  label: ReactNode
  htmlFor: string
  hint?: string | undefined
  wide?: boolean
  hidden?: boolean
  children: ReactNode
}) {
  return (
    <div className={wide ? 'field-wide' : 'field'} hidden={hidden}>
      <label htmlFor={htmlFor}>{label}</label>
      {children}
      {hint ? <p className="hint">{hint}</p> : null}
    </div>
  )
}

/** "x y z" or "x, y, z" → {x,y,z}; empty is undefined; anything else is null. */
function parsePos(text: string): Pos | null | undefined {
  const s = text.trim()
  if (!s) return undefined
  const nums = s
    .replace(/[()（）]/g, '')
    .split(/[\s,，]+/)
    .filter(Boolean)
    .map(Number)
  const [x, y, z] = nums
  return nums.length === 3 && nums.every(Number.isInteger) && x !== undefined && y !== undefined && z !== undefined ? { x, y, z } : null
}

/** Which item a "specific thing" entry is: the one in its key (id/meta), or for a class (ore:…) the recipe's first output. */
function thingItem(m: MethodEntry | null, picked: string | undefined): [string, string] {
  if (!m?.thing) return ['', '']
  const key = m.thing.startsWith('ore:') || m.thing.startsWith('any:') ? (picked ?? m.recipe?.out?.[0]?.[0] ?? '') : m.thing
  const cut = key.lastIndexOf('/')
  return cut > 0 ? [key.slice(0, cut), key.slice(cut + 1)] : [key, '']
}

type Values = Record<string, string>

/** The form's starting values for a kind, from the entry (or empty for a new one). */
function startValues(kind: string, m: MethodEntry | null, picked: string | undefined): Values {
  const why = m?.why ?? ''
  if (kind === 'part') return { prefix: m?.prefix ?? '', material: m?.material ?? '', way: m?.way ?? '', from: m?.from ?? '', why }
  if (kind === 'ready') return { ready: m ? `${m.text}${m.meta !== undefined ? `/${m.meta}` : ''}` : '', why }
  if (kind === 'same') return { use: m?.use ?? '', over: m?.over ?? '', why }
  if (kind === 'order') return { ways: (m?.ways ?? []).join('\n'), why }
  if (kind === 'thing') {
    // A record may be for a class of things (ore:plateSteel): editing starts from one item the recipe makes
    const [id0, meta0] = thingItem(m, picked)
    const isFluid = m?.thing?.startsWith('fluid:') === true
    const ref = m && !staleOf(m) ? recipeRefOf(m) : undefined
    return {
      what: isFluid ? 'fluid' : 'item',
      id: isFluid ? '' : id0,
      meta: isFluid ? '' : meta0,
      fluid: isFluid ? (m?.thing ?? '').slice(6) : '',
      recipe: ref === undefined ? '' : String(ref),
      why,
    }
  }
  const pos = (p: Partial<Pos> | undefined) => (p ? `${p.x} ${p.y} ${p.z}` : '')
  if (kind === 'location') return { name: m?.name ?? '', at: m ? pos(m) : '', to: pos(m?.to), dim: String(m?.dim ?? 0), what: m?.what ?? '', why }
  if (kind === 'setup') return { name: m?.name ?? '', text: m?.text ?? '', why }
  return { at: m ? pos(m) : '', does: m?.does ?? '', feed: pos(m?.feed), collect: pos(m?.collect), keep: m?.keep ?? '', why }
}

/** What the form sends for a kind. Throws when the coordinates do not read. */
function payloadOf(kind: string, f: Values, noTools: boolean): Record<string, unknown> {
  const s = (name: string) => (f[name] ?? '').trim()
  if (kind === 'part')
    return { part: s('prefix'), way: s('way'), ...(s('material') ? { material: s('material') } : {}), ...(s('from') ? { from: s('from') } : {}) }
  if (kind === 'ready') return { ready: s('ready') }
  if (kind === 'same') return { use: s('use'), over: s('over'), ...(noTools ? { noTools: true } : {}) }
  if (kind === 'order') {
    return {
      order: (f.ways ?? '')
        .split(/[\n›>]+/)
        .map((w) => w.trim())
        .filter(Boolean),
    }
  }
  if (kind === 'thing') {
    return f.what === 'fluid'
      ? { fluid: s('fluid'), recipe: Number(f.recipe) }
      : { id: s('id'), ...(f.meta !== '' ? { meta: Number(f.meta) } : {}), recipe: Number(f.recipe) }
  }
  if (kind === 'location') {
    const at = parsePos(f.at ?? '')
    const to = parsePos(f.to ?? '')
    if (!at || to === null) throw new Error(_('Write coordinates as three integers, for example -510 70 84'))
    const dim = Number(s('dim') || 0)
    if (!Number.isInteger(dim)) throw new Error(_('Write the dimension as a whole number: 0 is the overworld'))
    return { location: s('name'), at, ...(to ? { to } : {}), dim, what: s('what') }
  }
  if (kind === 'setup') return { setup: s('name'), text: (f.text ?? '').trim() }
  const machine = parsePos(f.at ?? '')
  const feed = parsePos(f.feed ?? '')
  const collect = parsePos(f.collect ?? '')
  if (!machine || feed === null || collect === null) throw new Error(_('Write coordinates as three integers, for example -510 70 84'))
  return { machine, does: s('does'), ...(feed ? { feed } : {}), ...(collect ? { collect } : {}), ...(s('keep') ? { keep: s('keep') } : {}) }
}

function MethodForm({ kind, m, error, picked }: { kind: string; m: MethodEntry | null; error: string; picked: string | undefined }) {
  const { _ } = useTranslation()
  const isNew = m === null
  const [f, setF] = useState<Values>(() => startValues(kind, m, picked))
  const [noTools, setNoTools] = useState(m?.noTools === true)
  const [busy, setBusy] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  useEffect(() => {
    if (!focusForm) return
    focusForm = false
    form.current?.querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea')?.focus()
  }, [])

  const value = (name: string) => f[name] ?? ''
  const set = (name: string) => (ev: { target: { value: string } }) => setF((prev) => ({ ...prev, [name]: ev.target.value }))
  const text = (id: string, name: string, attrs: InputHTMLAttributes<HTMLInputElement> = {}) => (
    <input id={id} type="text" value={value(name)} autoComplete="off" spellCheck={false} onChange={set(name)} {...attrs} />
  )

  let fields: ReactNode
  if (kind === 'part') {
    const prefix = value('prefix').trim()
    fields = (
      <>
        <div className="field">
          <label htmlFor="mf-prefix">
            {`${_('Which class of parts (ore dictionary prefix)')} `}
            <span className="muted">{prefix ? `= ${prefixLabel(prefix)}` : ''}</span>
          </label>
          {text('mf-prefix', 'prefix', { required: true, placeholder: 'plate' })}
          <p className="hint">{_('The part of an ore dictionary name before the material: the plate in plateSteel, stick, screw, wireGt01.')}</p>
        </div>
        <FieldOf
          label={_('Only for which material')}
          htmlFor="mf-material"
          hint={_('The second half of the ore dictionary name, such as Steel. Leave it empty for the whole class.')}
        >
          {text('mf-material', 'material', { placeholder: _('Empty = all materials') })}
        </FieldOf>
        <FieldOf
          label={_('Which method')}
          htmlFor="mf-way"
          hint={_('The recipe page name, as in NEI: {{examples}}…', { examples: wayExamples().join(_(', ')) })}
        >
          {text('mf-way', 'way', { required: true, placeholder: t(WAYS.plateBender) })}
        </FieldOf>
        <FieldOf
          label={_('From which material')}
          htmlFor="mf-from"
          hint={_('Another ore dictionary prefix, such as ingot. Leave it empty to use the first recipe this method lists.')}
        >
          {text('mf-from', 'from', { placeholder: 'ingot' })}
        </FieldOf>
      </>
    )
  } else if (kind === 'ready') {
    fields = (
      <FieldOf
        label={_('What to take ready-made')}
        htmlFor="mf-ready"
        hint={_(
          'An ore dictionary prefix (ingot: every ingot), an ore dictionary name (ingotSteel: steel ingot) or an item id (minecraft:stone/0; without /meta it means any meta). Click a slot in the inventory to see its id.',
        )}
        wide
      >
        {text('mf-ready', 'ready', { required: true, placeholder: _('ingot, ingotSteel or minecraft:stone/0') })}
      </FieldOf>
    )
  } else if (kind === 'same') {
    fields = (
      <>
        <FieldOf label={_('Use this one')} htmlFor="mf-use" hint={_('The recipe page name, as in NEI.')}>
          {text('mf-use', 'use', { required: true, placeholder: t(WAYS.shaped) })}
        </FieldOf>
        <FieldOf label={_('Instead of this one')} htmlFor="mf-over" hint={_('The name of the other method.')}>
          {text('mf-over', 'over', { required: true, placeholder: t(WAYS.assembler) })}
        </FieldOf>
        <div className="field-wide">
          <label className="check">
            <input id="mf-notools" type="checkbox" checked={noTools} onChange={(ev) => setNoTools(ev.target.checked)} />
            <span>{` ${_('Only when the recipe for {{way}} needs no tools', { way: value('use').trim() || _('the one used') })}`}</span>
          </label>
          <p className="hint">
            {_(
              'Tools are things like hammers, files and wrenches that are not used up. When this is checked, the entry does not count when the one used needs tools.',
            )}
          </p>
        </div>
      </>
    )
  } else if (kind === 'order') {
    fields = (
      <FieldOf label={_('Methods, first choice first')} htmlFor="mf-ways" hint={_('One per line, by recipe page name.')} wide>
        <textarea id="mf-ways" rows={4} required value={value('ways')} placeholder={wayExamples().join('\n')} onChange={set('ways')} />
      </FieldOf>
    )
  } else if (kind === 'thing') {
    const stale = m !== null && staleOf(m)
    fields = (
      <>
        <FieldOf label={_('Item or fluid')} htmlFor="mf-what">
          <select id="mf-what" value={value('what')} onChange={set('what')}>
            <option value="item">{_('Item')}</option>
            <option value="fluid">{_('Fluid')}</option>
          </select>
        </FieldOf>
        <div className="field-wide">
          <div className="fields" hidden={value('what') !== 'item'}>
            <FieldOf label={_('Item id')} htmlFor="mf-id" hint={_('Click that slot in the inventory to see its id.')}>
              {text('mf-id', 'id', { placeholder: 'gregtech:gt.metaitem.01' })}
            </FieldOf>
            <FieldOf label={_('Damage value (meta)')} htmlFor="mf-meta" hint={_('Empty means 0.')}>
              <input id="mf-meta" type="number" min={0} value={value('meta')} placeholder="0" onChange={set('meta')} />
            </FieldOf>
          </div>
          <FieldOf
            label={_('Fluid')}
            htmlFor="mf-fluid"
            hint={_('The fluid registry name (the one in brackets), or its name.')}
            hidden={value('what') !== 'fluid'}
          >
            {text('mf-fluid', 'fluid', { placeholder: 'molten.steel' })}
          </FieldOf>
        </div>
        <FieldOf
          label={_('Which recipe (number)')}
          htmlFor="mf-recipe"
          hint={
            stale
              ? _('The old one (#{{ref}}) can no longer be found: {{recipe}}. Use the current number.', { ref: m?.recipe?.ref, recipe: m?.recipe?.text })
              : _(
                  'The #number before each recipe when it looks up methods (as find_recipes gives it). Numbers change when the recipe book is re-exported; what is recorded is what the recipe looks like.',
                )
          }
        >
          <input id="mf-recipe" type="number" min={0} required value={value('recipe')} placeholder={_('Recipe number')} onChange={set('recipe')} />
        </FieldOf>
      </>
    )
  } else if (kind === 'location') {
    fields = (
      <>
        <FieldOf label={_('Name')} htmlFor="mf-name" hint={_('What you and it call this spot. Another entry with the same name is replaced.')}>
          {text('mf-name', 'name', { required: true, maxLength: 60, placeholder: _('Ore storage') })}
        </FieldOf>
        <FieldOf label={_('What is there')} htmlFor="mf-what" hint={_('One line.')}>
          {text('mf-what', 'what', { required: true, maxLength: 300, placeholder: _('Chests of raw ores, sorted by metal') })}
        </FieldOf>
        <FieldOf label={_('Position (x y z)')} htmlFor="mf-at">
          {text('mf-at', 'at', { required: true, placeholder: '-510 70 84' })}
        </FieldOf>
        <FieldOf label={_('Opposite corner (x y z)')} htmlFor="mf-to" hint={_('Optional: for an area, the corner across from the position.')}>
          {text('mf-to', 'to', { placeholder: '-498 74 92' })}
        </FieldOf>
        <FieldOf label={_('Dimension')} htmlFor="mf-dim" hint={_('Its number: 0 is the overworld, -1 the Nether.')}>
          <input id="mf-dim" type="number" step={1} required value={value('dim')} placeholder="0" onChange={set('dim')} />
        </FieldOf>
      </>
    )
  } else if (kind === 'setup') {
    fields = (
      <>
        <FieldOf label={_('Name')} htmlFor="mf-name" hint={_('What you and it call this part of the base. Another entry with the same name is replaced.')}>
          {text('mf-name', 'name', { required: true, maxLength: 60, placeholder: _('Ore processing line') })}
        </FieldOf>
        <FieldOf
          label={_('How it is arranged and run')}
          htmlFor="mf-text"
          hint={_('The locations it involves, by name; what feeds what; the settings that matter. Up to 1500 characters.')}
          wide
        >
          <textarea
            id="mf-text"
            rows={6}
            required
            maxLength={1500}
            value={value('text')}
            placeholder={_('Ores from “Ore storage” go into the macerator, its dust into the washer; the washer needs water from the tank behind it.')}
            onChange={set('text')}
          />
        </FieldOf>
      </>
    )
  } else {
    fields = (
      <>
        <FieldOf label={_('Where the machine is (x y z)')} htmlFor="mf-at">
          {text('mf-at', 'at', { required: true, placeholder: '-510 70 84' })}
        </FieldOf>
        <FieldOf label={_('What it is dedicated to')} htmlFor="mf-does">
          {text('mf-does', 'does', { required: true, maxLength: 300, placeholder: _('Only makes steel plates') })}
        </FieldOf>
        <FieldOf label={_('Input container (x y z)')} htmlFor="mf-feed" hint={_('Optional.')}>
          {text('mf-feed', 'feed', { placeholder: _('Input chest') })}
        </FieldOf>
        <FieldOf label={_('Output container (x y z)')} htmlFor="mf-collect" hint={_('Optional.')}>
          {text('mf-collect', 'collect', { placeholder: _('Output chest') })}
        </FieldOf>
        <FieldOf label={_('What about it to leave alone')} htmlFor="mf-keep" hint={_('Optional.')} wide>
          {text('mf-keep', 'keep', { maxLength: 300, placeholder: _('Do not remove the covers on the sides') })}
        </FieldOf>
      </>
    )
  }

  const submit = async (ev: SubmitEvent<HTMLFormElement>) => {
    ev.preventDefault()
    let payload: Record<string, unknown>
    try {
      payload = { ...payloadOf(kind, f, noTools), why: value('why').trim() }
    } catch (e) {
      update({ error: messageOf(e) })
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
      update({ error: _('Could not record it: {{message}}', { message: messageOf(e) }) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <form ref={form} className="method-form" onSubmit={(ev) => void submit(ev)}>
      <div className="fields">
        {fields}
        <FieldOf
          label={_('Why')}
          htmlFor="mf-why"
          hint={m && m.by === 'self' ? _('It set this entry itself; once you save it, it counts as set by you.') : ''}
          wide
        >
          <textarea
            id="mf-why"
            rows={2}
            maxLength={200}
            value={value('why')}
            placeholder={_('Why it is set this way (one sentence; it can see this)')}
            onChange={set('why')}
          />
        </FieldOf>
      </div>
      <p className="error" role="alert" hidden={!error}>
        {error}
      </p>
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          {isNew ? _('Record it') : _('Save')}
        </button>
        <button type="button" onClick={() => update({ editing: null, error: '' })}>
          {_('Cancel')}
        </button>
      </div>
    </form>
  )
}

function Section({ k, list, total, v }: { k: Kind; list: MethodEntry[]; total: number; v: MethodsView }) {
  const { _ } = useTranslation()
  const adding = v.editing === `new:${k.kind}`
  const canAdd = !k.unknown && !(k.kind === 'order' && total > 0)
  return (
    <section className="card methods" aria-label={k.title}>
      <div className="card-head">
        <h2>
          {k.title}
          <span className="muted count-note">{` ${total}`}</span>
        </h2>
        {canAdd && !adding ? (
          <button type="button" className="small" onClick={() => void edit(`new:${k.kind}`)}>
            {k.kind === 'order' ? _('Write one') : _('Add one')}
          </button>
        ) : null}
      </div>
      <p className="hint">{k.hint}</p>
      {adding ? <MethodForm kind={k.kind} m={null} error={v.error} picked={undefined} /> : null}
      {list.length === 0 ? (
        <p className="muted">{total === 0 ? (k.kind === 'order' ? _('Not set yet.') : _('None yet.')) : _('Filtered out.')}</p>
      ) : (
        <ul className="mlist">
          {list.map((m) => (
            <li key={m.key} className={`method${staleOf(m) ? ' stale' : ''}`}>
              {v.editing === m.key ? (
                <MethodForm kind={k.kind} m={m} error={v.error} picked={v.picked[m.key]} />
              ) : (
                <EntryView m={m} k={k} editing={v.editing !== null} />
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function Methods({ v, data }: { v: MethodsView; data: MethodsAnswer }) {
  const { _, t } = useTranslation()
  if (!data.available) return <Empty title={_('This brain has no base methods')} hint={_('The backend does not provide this store.')} />
  const all = data.entries ?? []
  const q = v.query.trim().toLowerCase()
  const shown = all.filter((m) => (!v.who || m.by === v.who) && (!q || textOf(m).toLowerCase().includes(q)))
  const stale = all.filter(staleOf)
  const kinds: Kind[] = [
    ...KINDS.map((k) => ({ ...k, title: t(k.title), hint: t(k.hint) })),
    ...[...new Set(all.map((m) => m.kind))]
      .filter((kind) => !KNOWN.has(kind))
      .map((kind) => ({
        kind,
        title: kind,
        hint: _('The panel does not know this kind yet: it is listed as the brain gives it and can only be removed.'),
        unknown: true,
      })),
  ]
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
      {kinds.map((k) => (
        <Section key={k.kind} k={k} list={shown.filter((m) => m.kind === k.kind)} total={all.filter((m) => m.kind === k.kind).length} v={v} />
      ))}
    </>
  )
}

export function MethodsPane({ visit }: { visit: number }) {
  const v = store.use()
  // biome-ignore lint/correctness/useExhaustiveDependencies: every visit to the tab loads it again, as entering the page did
  useEffect(() => {
    void load()
  }, [visit])
  if (v.failed) return <LoadError message={v.failed} retry={() => void load()} />
  return v.data ? <Methods v={v} data={v.data} /> : <Loading />
}
