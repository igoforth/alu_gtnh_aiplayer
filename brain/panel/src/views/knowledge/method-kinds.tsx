// The kinds of base method this page knows. Each says what its entries are, draws one, and has the form that changes one:
// its starting values, its fields and what it sends.

import { Fragment, type ReactNode } from 'react'
import { type Form, InputField, SelectField, TextField } from '@/components/form'
import { Badge } from '@/components/ui'
import { N_, _, t, useTranslation } from '@/i18n'

interface Pos {
  x: number
  y: number
  z: number
}

/** One entry, of any kind: the fields of the kinds this page knows, all optional, since the backend may add kinds. */
export interface MethodEntry {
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

/** The form's values, all text; `noTools` is "yes" or empty. */
export type Values = Record<string, string>

interface FieldsProps {
  form: Form<Values>
  m: MethodEntry | null
}

export interface Kind {
  title: string
  hint: string
  /** What a stale entry can no longer find. */
  stale?: string
  View: (props: { m: MethodEntry }) => ReactNode
  /** What the question before removing an entry says it is. */
  summary: (m: MethodEntry) => string
  /** The form's starting values (m null: a new entry). `picked` is the item a thing recorded as a class starts from. */
  start: (m: MethodEntry | null, picked: string | undefined) => Values
  Fields: (props: FieldsProps) => ReactNode
  /** What the form sends; `s` gives a value trimmed. Throws when the coordinates do not read. */
  payload: (s: (name: string) => string) => Record<string, unknown>
}

/**
 * Whether what this entry mentions can still be found (after the recipe book or item table was exported again): the
 * backend judges it and gives `stale`. Without a recipe book it does not judge, so look at the English line it gives
 * (a specific thing says NO LONGER IN THE RECIPE BOOK, the others [NOT FOUND ANY MORE …]).
 */
export function staleOf(m: MethodEntry): boolean {
  if (typeof m.stale === 'boolean') return m.stale
  if (m.kind === 'thing' && m.recipeNow === null) return true
  return /NO LONGER IN THE RECIPE BOOK|\[NOT FOUND ANY MORE/.test(m.line ?? '')
}

function StaleBadge({ m }: { m: MethodEntry }) {
  const { _, t } = useTranslation()
  const what = KINDS[m.kind]?.stale
  return <Badge text={_('Stale: {{what}}', { what: what ? t(what) : _('It is no longer in the current data') })} tone="bad" />
}

/** The mark at the end of an entry that is stale. */
const Stale = ({ m }: { m: MethodEntry }) =>
  staleOf(m) ? (
    <>
      {' '}
      <StaleBadge m={m} />
    </>
  ) : null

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

/** Only the values that are given: what goes in a request beside the ones that must be there. */
const given = <T,>(values: Record<string, T | undefined>) => Object.fromEntries(Object.entries(values).filter(([, v]) => v))

/** One of the form's text fields; its id is mf- and its name. */
function Text({ name, ...rest }: Omit<Parameters<typeof InputField<Values>>[0], 'id'>) {
  return <InputField name={name} id={`mf-${name}`} {...(rest.type ? {} : { autoComplete: 'off', spellCheck: false })} {...rest} />
}

// ── A class of parts ──

function PartView({ m }: { m: MethodEntry }) {
  const { _ } = useTranslation()
  return (
    <div className="m-main">
      <strong>{prefixLabel(m.prefix)}</strong>
      <span className="mono text-faint">{` ${m.prefix}`}</span>
      {m.material ? (
        phrase(_(', only for {{material}}'), { material: <span className="mono">{m.material}</span> })
      ) : (
        <span className="muted">{_(' (all materials)')}</span>
      )}
      <span className="text-faint">{' ← '}</span>
      <span className="m-way">{m.way}</span>
      {m.from
        ? phrase(_(', from {{from}}{{prefix}}'), {
            from: <strong>{prefixLabel(m.from)}</strong>,
            prefix: <span className="mono text-faint">{` ${m.from}`}</span>,
          })
        : null}
      <Stale m={m} />
    </div>
  )
}

function PartFields({ form }: FieldsProps) {
  const { _ } = useTranslation()
  const prefix = form[0].prefix?.trim()
  return (
    <>
      <Text
        form={form}
        name="prefix"
        required
        placeholder="plate"
        label={
          <>
            {`${_('Which class of parts (ore dictionary prefix)')} `}
            <span className="muted">{prefix ? `= ${prefixLabel(prefix)}` : ''}</span>
          </>
        }
        hint={_('The part of an ore dictionary name before the material: the plate in plateSteel, stick, screw, wireGt01.')}
      />
      <Text
        form={form}
        name="material"
        label={_('Only for which material')}
        placeholder={_('Empty = all materials')}
        hint={_('The second half of the ore dictionary name, such as Steel. Leave it empty for the whole class.')}
      />
      <Text
        form={form}
        name="way"
        label={_('Which method')}
        required
        placeholder={t(WAYS.plateBender)}
        hint={_('The recipe page name, as in NEI: {{examples}}…', { examples: wayExamples().join(_(', ')) })}
      />
      <Text
        form={form}
        name="from"
        label={_('From which material')}
        placeholder="ingot"
        hint={_('Another ore dictionary prefix, such as ingot. Leave it empty to use the first recipe this method lists.')}
      />
    </>
  )
}

const part: Kind = {
  title: N_('A class of parts'),
  hint: N_(
    'By ore dictionary prefix: which method this class of parts uses and which material it comes from. An entry for one material takes priority over one for the whole class.',
  ),
  stale: N_('This method is no longer in the current recipe book'),
  View: PartView,
  summary: (m) =>
    m.material
      ? _('{{part}} ({{material}}) ← {{way}}', { part: prefixLabel(m.prefix), material: m.material, way: m.way })
      : `${prefixLabel(m.prefix)} ← ${m.way}`,
  start: (m) => ({ prefix: m?.prefix ?? '', material: m?.material ?? '', way: m?.way ?? '', from: m?.from ?? '' }),
  Fields: PartFields,
  payload: (s) => ({ part: s('prefix'), way: s('way'), ...given({ material: s('material'), from: s('from') }) }),
}

// ── Taken ready-made: a class of parts (a prefix), an ore dictionary name, or one item ──

function ReadyView({ m }: { m: MethodEntry }) {
  const { _ } = useTranslation()
  const text = m.text ?? ''
  let what: ReactNode
  if (m.match === 'prefix') {
    what = (
      <>
        <strong>{prefixLabel(text)}</strong>
        <span className="mono text-faint">{` ${text}`}</span>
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
        <span className="mono text-faint">{` ${text}${m.meta !== undefined ? `/${m.meta}` : _(' (any meta)')}`}</span>
      </>
    )
  }
  return (
    <div className="m-main">
      {what}
      <span className="text-faint">{' → '}</span>
      <span className="text-ok">{_('taken ready-made, not made from its ingredients')}</span>
      <Stale m={m} />
    </div>
  )
}

const ready: Kind = {
  title: N_('Taken ready-made'),
  hint: N_(
    'These are used as they are and not made from below: working out materials stops at them and does not expand their ingredients. It can be a class of parts (an ore dictionary prefix: ingot is every ingot), an ore dictionary name (ingotSteel), or one item.',
  ),
  stale: N_('It is no longer in the item table'),
  View: ReadyView,
  summary: (m) => _('{{what}} taken ready-made', { what: m.match === 'item' ? (m.name ?? m.text) : m.text }),
  start: (m) => ({ ready: m ? `${m.text}${m.meta !== undefined ? `/${m.meta}` : ''}` : '' }),
  Fields: ({ form }) => (
    <Text
      form={form}
      name="ready"
      label={_('What to take ready-made')}
      required
      placeholder={_('ingot, ingotSteel or minecraft:stone/0')}
      wide
      hint={_(
        'An ore dictionary prefix (ingot: every ingot), an ore dictionary name (ingotSteel: steel ingot) or an item id (minecraft:stone/0; without /meta it means any meta). Click a slot in the inventory to see its id.',
      )}
    />
  ),
  payload: (s) => ({ ready: s('ready') }),
}

// ── When two cost the same: use, not over ──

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
      <Stale m={m} />
    </div>
  )
}

function SameFields({ form }: FieldsProps) {
  const { _ } = useTranslation()
  const [v, edit] = form
  return (
    <>
      <Text form={form} name="use" label={_('Use this one')} hint={_('The recipe page name, as in NEI.')} required placeholder={t(WAYS.shaped)} />
      <Text form={form} name="over" label={_('Instead of this one')} hint={_('The name of the other method.')} required placeholder={t(WAYS.assembler)} />
      <div className="field-wide">
        <label className="check">
          <input id="mf-notools" type="checkbox" checked={v.noTools === 'yes'} onChange={(ev) => edit({ noTools: ev.target.checked ? 'yes' : '' })} />
          <span>{` ${_('Only when the recipe for {{way}} needs no tools', { way: v.use?.trim() || _('the one used') })}`}</span>
        </label>
        <p className="hint">
          {_(
            'Tools are things like hammers, files and wrenches that are not used up. When this is checked, the entry does not count when the one used needs tools.',
          )}
        </p>
      </div>
    </>
  )
}

const same: Kind = {
  title: N_('When two cost the same'),
  hint: N_(
    'Which method to use when two methods make the same thing from the same materials (tools do not count as materials). It can be limited to when the one used needs no tools.',
  ),
  stale: N_('One of the methods is no longer in the current recipe book'),
  View: SameView,
  summary: (m) =>
    m.noTools
      ? _('Same materials: use {{use}}, not {{over}} (only when {{use}} needs no tools)', { use: m.use, over: m.over })
      : _('Same materials: use {{use}}, not {{over}}', { use: m.use, over: m.over }),
  start: (m) => ({ use: m?.use ?? '', over: m?.over ?? '', noTools: m?.noTools ? 'yes' : '' }),
  Fields: SameFields,
  payload: (s) => ({ use: s('use'), over: s('over'), ...given({ noTools: s('noTools') === 'yes' }) }),
}

// ── Overall order ──

function OrderView({ m }: { m: MethodEntry }) {
  return (
    <div className="m-main flex flex-wrap gap-x-0.5 gap-y-1 items-center">
      {(m.ways ?? []).map((w, n) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the methods in their order; a name may come twice
        <Fragment key={n}>
          {n > 0 ? <span className="text-faint">{' › '}</span> : null}
          <span className="m-way">{w}</span>
        </Fragment>
      ))}
      <Stale m={m} />
    </div>
  )
}

const order: Kind = {
  title: N_('Overall order'),
  hint: N_('Which methods come first when no more specific rule applies. There is only one of these.'),
  stale: N_('Some of the methods are no longer in the current recipe book'),
  View: OrderView,
  summary: (m) => (m.ways ?? []).join(' › '),
  start: (m) => ({ ways: (m?.ways ?? []).join('\n') }),
  Fields: ({ form }) => (
    <TextField
      form={form}
      name="ways"
      id="mf-ways"
      label={_('Methods, first choice first')}
      hint={_('One per line, by recipe page name.')}
      wide
      rows={4}
      required
      placeholder={wayExamples().join('\n')}
    />
  ),
  payload: (s) => ({
    order: s('ways')
      .split(/[\n›>]+/)
      .map((w) => w.trim())
      .filter(Boolean),
  }),
}

// ── Specific things ──

function ThingView({ m }: { m: MethodEntry }) {
  const { _ } = useTranslation()
  const stale = staleOf(m)
  const r = m.recipe
  return (
    <div className="m-main">
      <strong>{m.name || m.thing}</strong>
      <span className="mono text-faint" title={_('How this thing is written in the record')}>{` ${m.thing}`}</span>
      <span className="text-faint">{' ← '}</span>
      <span className="m-way">{r?.wayName ?? r?.way}</span>
      {stale ? (
        <StaleBadge m={m} />
      ) : (
        <span
          className="mono muted"
          title={typeof m.recipeNow === 'number' && m.recipeNow !== r?.ref ? _('It was #{{ref}} when recorded', { ref: r?.ref }) : _('Recipe number')}
        >{` #${recipeRefOf(m)}`}</span>
      )}
      <div className="text-md text-muted mt-0.25">
        {stale ? <span className="muted">{_('When recorded it was #{{ref}}: ', { ref: r?.ref })}</span> : null}
        {r?.text}
      </div>
    </div>
  )
}

/** Which item an entry is for: the one in its key (id/meta), or for a class (ore:…) the recipe's first output. */
function thingItem(m: MethodEntry | null, picked: string | undefined): [string, string] {
  if (!m?.thing) return ['', '']
  const key = m.thing.startsWith('ore:') || m.thing.startsWith('any:') ? (picked ?? m.recipe?.out?.[0]?.[0] ?? '') : m.thing
  const cut = key.lastIndexOf('/')
  return cut > 0 ? [key.slice(0, cut), key.slice(cut + 1)] : [key, '']
}

function ThingFields({ form, m }: FieldsProps) {
  const { _ } = useTranslation()
  const fluid = form[0].what === 'fluid'
  const stale = m !== null && staleOf(m)
  return (
    <>
      <SelectField form={form} name="what" id="mf-what" label={_('Item or fluid')}>
        <option value="item">{_('Item')}</option>
        <option value="fluid">{_('Fluid')}</option>
      </SelectField>
      <div className="field-wide">
        <div className="fields" hidden={fluid}>
          <Text form={form} name="id" label={_('Item id')} hint={_('Click that slot in the inventory to see its id.')} placeholder="gregtech:gt.metaitem.01" />
          <Text form={form} name="meta" label={_('Damage value (meta)')} hint={_('Empty means 0.')} type="number" min={0} placeholder="0" />
        </div>
        <Text
          form={form}
          name="fluid"
          label={_('Fluid')}
          hint={_('The fluid registry name (the one in brackets), or its name.')}
          hidden={!fluid}
          placeholder="molten.steel"
        />
      </div>
      <Text
        form={form}
        name="recipe"
        label={_('Which recipe (number)')}
        type="number"
        min={0}
        required
        placeholder={_('Recipe number')}
        hint={
          stale
            ? _('The old one (#{{ref}}) can no longer be found: {{recipe}}. Use the current number.', { ref: m?.recipe?.ref, recipe: m?.recipe?.text })
            : _(
                'The #number before each recipe when it looks up methods (as find_recipes gives it). Numbers change when the recipe book is re-exported; what is recorded is what the recipe looks like.',
              )
        }
      />
    </>
  )
}

const thing: Kind = {
  title: N_('Specific things'),
  hint: N_(
    'Which recipe to use for a thing. Recipe numbers change when the recipe book is re-exported, so it records what the recipe looks like and matches it back to the current number when it is used; ones that no longer match are marked stale.',
  ),
  stale: N_('This recipe is no longer in the recipe book'),
  View: ThingView,
  summary: (m) => `${m.name} ← ${m.recipe?.wayName ?? ''} ${m.recipe?.text ?? ''}`,
  start: (m, picked) => {
    // A record may be for a class of things (ore:plateSteel): editing starts from one item the recipe makes
    const fluid = m?.thing?.startsWith('fluid:') ? m.thing.slice(6) : undefined
    const [id, meta] = fluid === undefined ? thingItem(m, picked) : ['', '']
    const ref = m && !staleOf(m) ? recipeRefOf(m) : undefined
    return { what: fluid === undefined ? 'item' : 'fluid', id, meta, fluid: fluid ?? '', recipe: ref === undefined ? '' : String(ref) }
  },
  Fields: ThingFields,
  payload: (s) => ({
    ...(s('what') === 'fluid' ? { fluid: s('fluid') } : { id: s('id'), ...(s('meta') ? { meta: Number(s('meta')) } : {}) }),
    recipe: Number(s('recipe')),
  }),
}

// ── Machine uses ──

const posText = (p: Partial<Pos> | undefined): string => (p ? `(${p.x}, ${p.y}, ${p.z})` : '')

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
      <div className="mt-0.25">{m.does}</div>
      {rows.length > 0 ? (
        <div className="flex flex-wrap gap-x-3.5 gap-y-0.5 text-md">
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

function MachineFields({ form }: FieldsProps) {
  const { _ } = useTranslation()
  return (
    <>
      <Text form={form} name="at" label={_('Where the machine is (x y z)')} required placeholder="-510 70 84" />
      <Text form={form} name="does" label={_('What it is dedicated to')} required maxLength={300} placeholder={_('Only makes steel plates')} />
      <Text form={form} name="feed" label={_('Input container (x y z)')} hint={_('Optional.')} placeholder={_('Input chest')} />
      <Text form={form} name="collect" label={_('Output container (x y z)')} hint={_('Optional.')} placeholder={_('Output chest')} />
      <Text
        form={form}
        name="keep"
        label={_('What about it to leave alone')}
        hint={_('Optional.')}
        wide
        maxLength={300}
        placeholder={_('Do not remove the covers on the sides')}
      />
    </>
  )
}

const machine: Kind = {
  title: N_('Machine uses'),
  hint: N_('What a machine is dedicated to, where its input and output chests are, and what about it to leave alone.'),
  View: MachineView,
  summary: (m) => _('{{machine}} {{pos}}: {{does}}', { machine: m.name ?? _('Machine'), pos: posText(m), does: m.does }),
  start: (m) => {
    const pos = (p: Partial<Pos> | null | undefined) => (p ? `${p.x} ${p.y} ${p.z}` : '')
    return { at: pos(m), does: m?.does ?? '', feed: pos(m?.feed), collect: pos(m?.collect), keep: m?.keep ?? '' }
  },
  Fields: MachineFields,
  payload: (s) => {
    const [at, feed, collect] = [parsePos(s('at')), parsePos(s('feed')), parsePos(s('collect'))]
    if (!at || feed === null || collect === null) throw new Error(_('Write coordinates as three integers, for example -510 70 84'))
    return { machine: at, does: s('does'), ...given<unknown>({ feed, collect, keep: s('keep') }) }
  },
}

/** The kinds in the order they are listed (titles and explanations are keys, translated where shown). */
export const KINDS: Record<string, Kind> = { part, ready, same, order, thing, machine }

/** The words of an entry that the search looks in. */
export function textOf(m: MethodEntry): string {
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
    ...(m.ways ?? []),
    m.x !== undefined ? `${m.x},${m.y},${m.z}` : '',
  ]
    .filter(Boolean)
    .join(' ')
}
