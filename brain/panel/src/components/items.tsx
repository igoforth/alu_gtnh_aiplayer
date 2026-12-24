'use client'

// The game-looking pieces: item slots (icon, count, durability bar, the hover tooltip), the inventory, the open screen,
// and the selected slot's details with its tooltip text. Pictures are scaled up by whole numbers and never smoothed
// (image-rendering: pixelated in the stylesheet). Hearts, drumsticks and heads are in sprites.tsx.

import { type CSSProperties, Fragment, type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { N_, _, currentLanguage, t, useTranslation } from '@/i18n'
import { api } from '@/lib/api'
import { createStore } from '@/lib/store'

/** A slot's icon size in pixels. The slot itself is 36: a 2-pixel sunken border all round. */
const ICON = 32

/**
 * How the brain says to draw an item (panel/live.ts): { icon: n } the n-th of the item icon sheets; { tex: n } the n-th
 * tile of the block texture atlas (16 pixels, scaled up), maybe tinted; { color, known } no picture: a colored square
 * with the first letter of the name.
 */
export interface ItemLook {
  icon?: number
  tex?: number
  tint?: number[]
  color?: number[]
  known?: boolean
}

export interface ItemView {
  id: string
  meta?: number
  count: number
  /** The local name (the item table's), else the body's English name, else the id. */
  name: string
  /** The body's English name, when it differs from name. */
  en?: string | undefined
  /** Durability left, 0–1 (tools only). */
  durability?: number
  look?: ItemLook
}

/** One slot. label: what an empty one says ("Helmet (empty)"); mark: the faint letter in an empty one. */
export interface SlotView {
  slot?: number | undefined
  item?: ItemView | null | undefined
  held?: boolean
  /** An open screen's slot that belongs to its own inventory. */
  own?: boolean
  /** Nothing can be put in (a machine's output). */
  takesNothing?: boolean
  /** Display only, nothing really in it (a programmed circuit's setting). */
  ghost?: boolean
  label?: string | undefined
  mark?: string | undefined
}

/** Where the two picture sheets are and how they are cut; either is null when the brain has none. */
export interface Looks {
  icons?: { columns: number; rows: number; sheets: string[] } | null
  textures?: { url: string; columns: number; rows: number } | null
}

/** Something on an open screen besides its slots (docs/PROTOCOL.md, "controls on a screen"): shown, never operated. */
export interface ScreenControl {
  panel?: string
  key: string
  name: string
  /** switch | choice | number | text | panel | fluid | button | value | other */
  kind: string
  value?: string | number | boolean
  readOnly?: boolean
  open?: boolean
  options?: string[]
  fluid?: { id?: string; name?: string; look?: ItemLook; amount: number; capacity?: number; fills?: boolean; drains?: boolean }
}

export interface ScreenView {
  name: string
  slots?: SlotView[]
  cursor?: ItemView | null
  controls?: ScreenControl[]
  controlsTotal?: number
}

/** What the inventory panel reads of /api/live (while it is online). */
export interface InventoryView {
  looks?: Looks | null
  inventory?: SlotView[]
  heldSlot?: number | null
  freeSlots?: number | null
  /** The armor slots in the protocol's order: 0 boots, 1 leggings, 2 chestplate, 3 helmet. */
  armor?: (ItemView | null)[]
  /** Worn outside the armor slots (the back slot of the adventure backpack mod), only while something is. */
  worn?: { slot: string; item: ItemView }[]
}

/** The name to show: the body's English name when the panel is in English and the body gave one, otherwise the local name. */
const shownName = (item: Pick<ItemView, 'name' | 'en'>): string => (currentLanguage() === 'eng' && item.en) || item.name

/** How many of a thing: "1 item", "64 items". */
const amountText = (n: number): string => (n === 1 ? _('1 item') : _('{{n}} items', { n }))

// ── Icons ──

/** An item's icon; with no picture sheet (or no picture in it), a colored square with the name's first letter. */
export function ItemIcon({ item, looks, size = ICON }: { item: Pick<ItemView, 'name' | 'en' | 'look'>; looks: Looks | null | undefined; size?: number }) {
  const look = item.look ?? {}
  const style: CSSProperties = { width: `${size}px`, height: `${size}px` }
  const icons = looks?.icons
  const textures = looks?.textures
  if (typeof look.icon === 'number' && icons) {
    const perSheet = icons.columns * icons.rows
    const sheet = Math.floor(look.icon / perSheet)
    const cell = look.icon % perSheet
    Object.assign(style, {
      backgroundImage: `url("${icons.sheets[sheet]}")`,
      backgroundSize: `${icons.columns * size}px ${icons.rows * size}px`,
      backgroundPosition: `-${(cell % icons.columns) * size}px -${Math.floor(cell / icons.columns) * size}px`,
    })
    return <span className="icon sprite" aria-hidden="true" style={style} />
  }
  if (typeof look.tex === 'number' && textures) {
    Object.assign(style, {
      backgroundImage: `url("${textures.url}")`,
      backgroundSize: `${textures.columns * size}px ${textures.rows * size}px`,
      backgroundPosition: `-${(look.tex % textures.columns) * size}px -${Math.floor(look.tex / textures.columns) * size}px`,
    })
    // Grey textures (grass, leaves) are tinted: multiplied with the background color
    if (look.tint) Object.assign(style, { backgroundColor: `rgb(${look.tint.join(',')})`, backgroundBlendMode: 'multiply' })
    return <span className="icon sprite block" aria-hidden="true" style={style} />
  }
  const color = Array.isArray(look.color) ? look.color : [120, 120, 120]
  const [r = 0, g = 0, b = 0] = color
  // Dark letters on a light square, light ones on a dark square
  const light = (r * 299 + g * 587 + b * 114) / 1000 > 140
  Object.assign(style, { backgroundColor: `rgb(${color.join(',')})`, color: light ? '#1b1b1b' : '#f4f4f4', fontSize: `${Math.round(size * 0.5)}px` })
  return (
    <span className={`icon swatch${look.known === false ? ' guess' : ''}`} aria-hidden="true" style={style}>
      {[...(shownName(item) ?? '?')][0] ?? '?'}
    </span>
  )
}

const countText = (n: number): string => (n >= 100000 ? `${Math.round(n / 1000)}k` : n >= 10000 ? `${(n / 1000).toFixed(1)}k` : String(n))

// ── The hover tooltip (the game's small dark box) ──

/** The slot whose tooltip shows, and where the pointer (or the focused slot's corner) is. */
const tipStore = createStore<{ slot: SlotView; x: number; y: number } | null>(null)

const showTip = (slot: SlotView, x: number, y: number): void => tipStore.set({ slot, x, y })
const hideTip = (): void => tipStore.set(null)

function TipLines({ slot }: { slot: SlotView }) {
  const { _ } = useTranslation()
  const item = slot.item
  if (!item) return <div className="text-[#a8a8a8] text-xs">{slot.label ?? _('Empty slot')}</div>
  // The name in the panel's language first, the other one under it
  const [first, second] = currentLanguage() === 'eng' && item.en ? [item.en, item.name] : [item.name, item.en]
  const facts = [amountText(item.count)]
  if (typeof item.durability === 'number') facts.push(_('Durability {{percent}}% left', { percent: Math.round(item.durability * 100) }))
  if (slot.held) facts.push(_('Held'))
  if (slot.takesNothing) facts.push(_('Output slot'))
  if (slot.ghost) facts.push(_('Display only; nothing is really in it'))
  return (
    <>
      <div className="font-semibold">{first}</div>
      {second ? <div className="text-[#a8a8a8] text-xs">{second}</div> : null}
      <div className="text-[#7c7c8a] font-mono text-2xs leading-[normal] font-normal wrap-anywhere">{`${item.id}${item.meta ? ` / ${item.meta}` : ''}`}</div>
      <div className="text-[#a8a8a8] text-xs">{facts.join(' · ')}</div>
      {item.look?.known === false ? <div className="text-[#a8a8a8] text-xs">{_('No icon for it; the colored square only tells it apart')}</div> : null}
    </>
  )
}

/**
 * The tooltip box, in the page's body so nothing clips it: one for all the slots on the page. Mount it once where slots
 * are shown. It sits beside the pointer, flipped to the other side near the window's edges.
 */
export function ItemTip() {
  const tip = tipStore.use()
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !tip) return
    const pad = 14
    const w = el.offsetWidth
    const hgt = el.offsetHeight
    let left = tip.x + pad
    let top = tip.y - hgt - 6
    if (left + w > window.innerWidth - 6) left = Math.max(6, tip.x - w - pad)
    if (top < 6) top = Math.min(window.innerHeight - hgt - 6, tip.y + pad)
    el.style.left = `${left}px`
    el.style.top = `${top}px`
  }, [tip])
  // A tooltip left showing when the slots go away (the page is left, it goes offline) is hidden for next time
  useEffect(() => () => hideTip(), [])
  return createPortal(
    <div
      ref={ref}
      className="mc-tip fixed z-50 max-w-80 py-1.25 px-2 [background:rgba(16,0,16,0.95)] border-2 border-[#2d0a63] [box-shadow:0_0_0_2px_rgba(16,0,16,0.95)] rounded-[2px] text-white text-md leading-[1.45] pointer-events-none"
      role="tooltip"
      hidden={!tip}
    >
      {tip ? <TipLines slot={tip.slot} /> : null}
    </div>,
    document.body,
  )
}

// ── Slots ──

/**
 * One slot. Hovering or focusing it shows the tooltip; clicking it picks it (onPick), and the details under the panels
 * follow.
 */
export function Slot({
  slot,
  looks,
  onPick,
  tabIndex,
  ref,
}: {
  slot: SlotView
  looks: Looks | null | undefined
  onPick?: ((slot: SlotView) => void) | undefined
  tabIndex?: number
  ref?: (el: HTMLButtonElement | null) => void
}) {
  const { _ } = useTranslation()
  const item = slot.item
  const label = item
    ? slot.held
      ? _('{{name}}, {{amount}}, held', { name: shownName(item), amount: amountText(item.count) })
      : _('{{name}}, {{amount}}', { name: shownName(item), amount: amountText(item.count) })
    : (slot.label ?? _('Empty slot'))
  let inside: ReactNode = null
  if (item) {
    inside = (
      <>
        <ItemIcon item={item} looks={looks} />
        {item.count !== 1 ? <span className="count">{countText(item.count)}</span> : null}
        {typeof item.durability === 'number' && item.durability < 0.999 ? (
          <span className="dura absolute left-1 right-1 bottom-0.75 h-1 bg-black pointer-events-none">
            <span
              style={{ width: `${Math.max(4, Math.round(item.durability * 100))}%`, backgroundColor: `hsl(${Math.round(item.durability * 120)}, 90%, 45%)` }}
            />
          </span>
        ) : null}
      </>
    )
  } else if (slot.mark) {
    inside = <span className="mark absolute inset-0 grid place-items-center text-[15px] text-[#6f6f6f]">{slot.mark}</span>
  }
  return (
    <button
      ref={ref}
      type="button"
      className={`slot${slot.held ? ' held' : ''}${slot.takesNothing ? ' output' : ''}${slot.ghost ? ' ghost' : ''}${item ? '' : ' empty'}`}
      aria-label={label}
      tabIndex={tabIndex}
      onMouseEnter={(ev) => showTip(slot, ev.clientX, ev.clientY)}
      onMouseMove={(ev) => showTip(slot, ev.clientX, ev.clientY)}
      onMouseLeave={hideTip}
      onFocus={(ev) => {
        const r = ev.currentTarget.getBoundingClientRect()
        showTip(slot, r.right - 8, r.top)
      }}
      onBlur={hideTip}
      onClick={onPick ? () => onPick(slot) : undefined}
    >
      {inside}
    </button>
  )
}

const ARROWS: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, Home: Number.NEGATIVE_INFINITY, End: Number.POSITIVE_INFINITY }

/**
 * A group of slots takes one Tab stop: Tab goes into the group and the arrow keys move between its slots (columns to a
 * row), instead of dozens of Tabs to get out.
 */
function SlotGrid({
  className,
  label,
  columns,
  slots,
  looks,
  onPick,
}: {
  className: string
  label: string
  columns: number
  slots: SlotView[]
  looks: Looks | null | undefined
  onPick?: ((slot: SlotView, n: number) => void) | undefined
}) {
  const { _ } = useTranslation()
  const [current, setCurrent] = useState(0)
  const cells = useRef<(HTMLButtonElement | null)[]>([])
  const stop = Math.min(current, slots.length - 1)
  const onKeyDown = (ev: KeyboardEvent<HTMLDivElement>) => {
    const step = ev.key === 'ArrowUp' ? -columns : ev.key === 'ArrowDown' ? columns : ARROWS[ev.key]
    if (step === undefined) return
    const at = cells.current.indexOf(document.activeElement as HTMLButtonElement | null)
    if (at < 0) return
    const last = slots.length - 1
    const next = Math.max(0, Math.min(last, step === Number.NEGATIVE_INFINITY ? 0 : step === Number.POSITIVE_INFINITY ? last : at + step))
    ev.preventDefault()
    setCurrent(next)
    cells.current[next]?.focus()
  }
  return (
    <div className={className} role="group" aria-label={_('{{label}} (arrow keys move between slots)', { label })} onKeyDown={onKeyDown}>
      {slots.map((s, n) => (
        <Slot
          // biome-ignore lint/suspicious/noArrayIndexKey: a slot's place in the grid is what it is
          key={n}
          ref={(el) => {
            cells.current[n] = el
          }}
          slot={s}
          looks={looks}
          onPick={onPick ? (picked) => onPick(picked, n) : undefined}
          tabIndex={n === stop ? 0 : -1}
        />
      ))}
    </div>
  )
}

/** Worn places besides the armor slots (the slot names the body gives). Keys: show them with t(). */
const WORN_SLOTS: Record<string, string> = { back: N_('Back') }

const ARMOR = [
  { index: 3, label: N_('Helmet (empty)'), mark: N_('H') },
  { index: 2, label: N_('Chestplate (empty)'), mark: N_('C') },
  { index: 1, label: N_('Leggings (empty)'), mark: N_('L') },
  { index: 0, label: N_('Boots (empty)'), mark: N_('F') },
]

/** Which slot was picked: an inventory slot by number, an open screen's by number, armor and worn ones by place. */
export type SlotPick = { where: 'inv'; slot: number } | { where: 'screen'; slot: number } | { where: 'armor'; index: number } | { where: 'worn'; index: number }

/**
 * The inventory: four armor slots, the backpack 9×3, the hotbar's 9 (the held one framed in white). Numbered as in the
 * game: 0–8 the hotbar, 9–35 the backpack.
 */
export function InventoryPanel({ live, onPick }: { live: InventoryView; onPick?: (pick: SlotPick, slot: SlotView) => void }) {
  const { _, t } = useTranslation()
  const looks = live.looks
  const bySlot = new Map((live.inventory ?? []).map((s) => [s.slot, s]))
  const cell = (n: number): SlotView => ({
    slot: n,
    item: bySlot.get(n)?.item ?? undefined,
    held: n === live.heldSlot,
    label: n === live.heldSlot ? _('Empty hand') : undefined,
  })
  const range = (from: number, to: number) => Array.from({ length: to - from }, (_unused, i) => cell(from + i))
  const held = bySlot.get(live.heldSlot ?? undefined)?.item
  const used = (live.inventory ?? []).length
  const worn = live.worn ?? []
  const pickSlot = (s: SlotView) => {
    if (s.slot !== undefined) onPick?.({ where: 'inv', slot: s.slot }, s)
  }
  return (
    <div className="w-88 max-w-full pt-2.5 pb-3 px-3 bg-[#c6c6c6] text-[#3f3f3f] border-2 border-black rounded-[3px] [box-shadow:inset_2px_2px_0_#fff,inset_-2px_-2px_0_#555] inventory">
      <div className="mc-title">
        <span>{_('Inventory')}</span>
        <span className="mc-note">
          {typeof live.freeSlots === 'number'
            ? live.freeSlots === 1
              ? _('1 slot free')
              : _('{{n}} slots free', { n: live.freeSlots })
            : used === 1
              ? _('1 slot used')
              : _('{{n}} slots used', { n: used })}
        </span>
      </div>
      <div className="flex items-center gap-3.5 mb-2 mx-0.5">
        <SlotGrid
          className="slots armor"
          label={_('Armor')}
          columns={4}
          slots={ARMOR.map((a) => ({ item: live.armor?.[a.index] ?? undefined, label: t(a.label), mark: t(a.mark) }))}
          looks={looks}
          onPick={(s, n) => onPick?.({ where: 'armor', index: ARMOR[n]?.index ?? 0 }, s)}
        />
        {/* The back slot (the adventure backpack mod's copter pack, a backpack…): only while something is worn there */}
        {worn.length > 0 ? (
          <SlotGrid
            className="slots worn"
            label={_('Back')}
            columns={worn.length}
            slots={worn.map((w) => ({ item: w.item, label: WORN_SLOTS[w.slot] ? t(WORN_SLOTS[w.slot] ?? '') : w.slot, mark: _('B') }))}
            looks={looks}
            onPick={(s, n) => onPick?.({ where: 'worn', index: n }, s)}
          />
        ) : null}
        <div className="inv-held flex flex-col min-w-0">
          <span className="mc-note">{_('Holding')}</span>
          <span className="inv-held-name truncate font-semibold">{held ? shownName(held) : _('Empty hand')}</span>
        </div>
      </div>
      <SlotGrid className="slots grid9" label={_('Backpack')} columns={9} slots={range(9, 36)} looks={looks} onPick={pickSlot} />
      <SlotGrid className="slots grid9 hotbar" label={_('Hotbar')} columns={9} slots={range(0, 9)} looks={looks} onPick={pickSlot} />
    </div>
  )
}

/** The picked slot as it is now (null when it is no longer there). */
export function pickedSlot(live: InventoryView & { screen?: ScreenView | null }, pick: SlotPick | null): SlotView | null {
  if (!pick) return null
  if (pick.where === 'inv') return (live.inventory ?? []).find((s) => s.slot === pick.slot) ?? null
  if (pick.where === 'screen') return (live.screen?.slots ?? []).find((s) => s.slot === pick.slot) ?? null
  if (pick.where === 'armor') return { item: live.armor?.[pick.index] ?? undefined }
  return { item: live.worn?.[pick.index]?.item }
}

/** The body gives only a screen's class name (ContainerChisel and the like). Common kinds are named for people, the class name after. */
const SCREEN_KINDS: [RegExp, string][] = [
  [/cover/i, N_('Cover')],
  [/chisel/i, N_('Chisel')],
  [/drawer/i, N_('Drawer')],
  [/backpack|bag/i, N_('Backpack')],
  [/workbench|crafting/i, N_('Crafting table')],
  [/furnace/i, N_('Furnace')],
  [/chest|crate|barrel/i, N_('Chest')],
  [/^GT_|^MTE|gregtech|ModularUI/i, N_('GregTech machine')],
]

export function screenTitle(name: string | null | undefined): string {
  if (!name) return _('(no name)')
  const kind = SCREEN_KINDS.find(([re]) => re.test(name))
  return kind ? _('{{kind}} ({{name}})', { kind: t(kind[1]), name }) : name
}

const compactNumber = (n: unknown): string => (typeof n === 'number' ? n.toLocaleString('zh-CN') : '?')

/** One thing on a screen besides its slots: a switch on or off, a tab open or not, a fluid slot's fluid, the chosen option… View only. */
function ControlRow({ c, looks }: { c: ScreenControl; looks: Looks | null | undefined }) {
  const { _ } = useTranslation()
  const name = (
    <span className="truncate font-mono text-xs min-w-0" title={c.key}>
      {c.name}
    </span>
  )
  const lock = c.readOnly ? (
    <span className="flex-none text-[11px] text-[#5a5a5a]" title={_('Display only; players cannot change it')}>
      {_('Read-only')}
    </span>
  ) : null
  if (c.kind === 'switch') {
    const on = c.value === true
    return (
      <div className={`ctl switch${on ? ' on' : ''}`}>
        <span
          className="size-3 flex-none bg-[#5b1f1f] [box-shadow:inset_2px_2px_0_#373737,inset_-2px_-2px_0_#fff] in-[.ctl.switch.on]:bg-[#3fbf4a]"
          role="img"
          aria-label={on ? _('Switched on') : _('Switched off')}
        />
        {name}
        <span className="ctl-value">{on ? _('On') : _('Off')}</span>
        {lock}
      </div>
    )
  }
  if (c.kind === 'panel') {
    return (
      <div className={`ctl tab${c.open ? ' on' : ''}`}>
        <span className="ctl-kind">{_('Tab')}</span>
        {name}
        <span className="ctl-value">{c.open ? _('Opened') : _('Not opened')}</span>
      </div>
    )
  }
  if (c.kind === 'fluid') {
    const f = c.fluid ?? { amount: 0 }
    const has = f.id !== undefined && f.amount > 0
    const ratio = has && (f.capacity ?? 0) > 0 ? Math.min(1, f.amount / (f.capacity ?? 1)) : 0
    const ways = [f.fills ? _('Can fill') : '', f.drains ? _('Can drain') : ''].filter(Boolean).join(_(', '))
    return (
      <div className="ctl fluid" title={`${c.key}${f.id ? `\n${f.id}` : ''}`}>
        <span className="ctl-kind">{_('Fluid slot')}</span>
        {has && f.look ? <ItemIcon item={{ name: f.name ?? '', look: f.look }} looks={looks} size={16} /> : null}
        <span className="ctl-fluid truncate font-semibold min-w-0">{has ? (f.name ?? f.id) : _('Empty')}</span>
        <span
          className="ctl-tank flex-[1_1_40px] min-w-7.5 max-w-22.5 h-2.5 bg-[#8b8b8b] [box-shadow:inset_2px_2px_0_#373737,inset_-2px_-2px_0_#fff] p-0.5"
          role="img"
          aria-label={has ? _('{{percent}}% full', { percent: Math.round(ratio * 100) }) : _('Empty')}
        >
          <span style={{ width: `${Math.round(ratio * 100)}%` }} />
        </span>
        <span className="ctl-value">
          {has
            ? `${compactNumber(f.amount)}${f.capacity ? ` / ${compactNumber(f.capacity)}` : ''} mB`
            : f.capacity
              ? _('Holds {{amount}} mB', { amount: compactNumber(f.capacity) })
              : ''}
        </span>
        {ways ? <span className="flex-none text-[11px] text-[#5a5a5a]">{ways}</span> : null}
      </div>
    )
  }
  if (c.kind === 'choice') {
    const options = c.options ?? []
    return (
      <div className="ctl">
        <span className="ctl-kind">{_('Option')}</span>
        {name}
        <span className="ctl-value" title={options.length > 0 ? _('Choices: {{options}}', { options: options.join(_(', ')) }) : ''}>
          {String(c.value ?? '—')}
        </span>
        {lock}
      </div>
    )
  }
  if (c.kind === 'button') {
    return (
      <div className="ctl">
        <span className="ctl-kind">{_('Button')}</span>
        {name}
      </div>
    )
  }
  const kinds: Record<string, string> = { number: _('Number'), text: _('Text'), value: _('Display') }
  return (
    <div className="ctl">
      <span className="ctl-kind">{kinds[c.kind] ?? c.kind}</span>
      {name}
      {c.value !== undefined ? <span className="ctl-value">{String(c.value)}</span> : null}
      {lock}
    </div>
  )
}

/** The controls grouped by the panel they are on; with only one panel its name is left out. */
function ControlsBlock({ screen, looks }: { screen: ScreenView; looks: Looks | null | undefined }) {
  const { _ } = useTranslation()
  const controls = screen.controls ?? []
  if (controls.length === 0) return null
  const panels = new Map<string, ScreenControl[]>()
  for (const c of controls) {
    const key = c.panel ?? ''
    const list = panels.get(key) ?? []
    list.push(c)
    panels.set(key, list)
  }
  const total = screen.controlsTotal ?? controls.length
  return (
    <div className="mt-2.5 pt-2 border-t-2 border-t-[#8b8b8b]" role="group" aria-label={_('Controls on the interface')}>
      <div className="mc-title">
        <span>{_('Besides the slots')}</span>
        <span className="mc-note">
          {total > controls.length
            ? _('{{total}} in all, {{shown}} listed here; view only', { total, shown: controls.length })
            : _('{{total}} in all; view only', { total })}
        </span>
      </div>
      {[...panels.entries()].map(([panel, list]) => (
        <ControlGroup key={panel} panel={panels.size > 1 && panel ? panel : ''} list={list} looks={looks} />
      ))}
    </div>
  )
}

function ControlGroup({ panel, list, looks }: { panel: string; list: ScreenControl[]; looks: Looks | null | undefined }) {
  return (
    <>
      {panel ? <div className="font-mono text-[11px] leading-[normal] font-normal text-[#555] mt-1.5 mb-0.5 wrap-anywhere">{panel}</div> : null}
      {list.map((c, n) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the controls come in the screen's own order; keys can repeat
        <ControlRow key={n} c={c} looks={looks} />
      ))}
    </>
  )
}

/** The open screen (a chest, a machine): only its own slots; the inventory's are drawn above already. */
export function ScreenPanel({
  screen,
  looks,
  onPick,
}: {
  screen: ScreenView
  looks: Looks | null | undefined
  onPick?: (pick: SlotPick, slot: SlotView) => void
}) {
  const { _ } = useTranslation()
  const theirs = (screen.slots ?? []).filter((s) => !s.own)
  const filled = theirs.filter((s) => s.item).length
  return (
    <div className="w-88 max-w-full pt-2.5 pb-3 px-3 bg-[#c6c6c6] text-[#3f3f3f] border-2 border-black rounded-[3px] [box-shadow:inset_2px_2px_0_#fff,inset_-2px_-2px_0_#555] screen">
      <div className="mc-title">
        <span>{_('Open interface: {{title}}', { title: screenTitle(screen.name) })}</span>
        <span className="mc-note">
          {theirs.length === 1 ? _('1 slot, {{filled}} filled', { filled }) : _('{{slots}} slots, {{filled}} filled', { slots: theirs.length, filled })}
        </span>
      </div>
      <p className="mc-note -mt-1 mb-1.5">
        {theirs.some((s) => s.takesNothing)
          ? _('In slot number order, not their positions in the game. The light ones are output slots.')
          : _('In slot number order, not their positions in the game.')}
      </p>
      {theirs.length === 0 ? (
        <p className="mc-note">{_('This interface has no slots of its own.')}</p>
      ) : (
        <SlotGrid
          className="slots grid9"
          label={_('Interface slots')}
          columns={9}
          slots={theirs}
          looks={looks}
          onPick={(s) => {
            if (s.slot !== undefined) onPick?.({ where: 'screen', slot: s.slot }, s)
          }}
        />
      )}
      {screen.cursor ? <p className="mc-note">{_('On the cursor: {{name}} ×{{n}}', { name: shownName(screen.cursor), n: screen.cursor.count })}</p> : null}
      <ControlsBlock screen={screen} looks={looks} />
    </div>
  )
}

// ── The picked slot: what it is, and its tooltip text ──

/** One item's tooltip text: the lines under its name with no key held (tip), and while holding Shift or Ctrl. */
interface ItemTooltip {
  tip?: string[]
  shift?: string[]
  ctrl?: string[]
}

type Screen = 'tip' | 'shift' | 'ctrl'
const SCREENS: [Screen, string][] = [
  ['tip', N_('No key')],
  ['shift', N_('Holding Shift')],
  ['ctrl', N_('Holding Ctrl')],
]

/**
 * Tooltips asked for: "id/meta" → its tooltip, null when it has none. available is false when the brain has no such
 * data (or no such endpoint). screen: the view last looked at (no key / Shift / Ctrl): picking another slot stays on it
 * when that one has it.
 */
const tooltipStore = createStore<{ table: ReadonlyMap<string, ItemTooltip | null>; available: boolean; screen: Screen }>({
  table: new Map(),
  available: true,
  screen: 'tip',
})
const asking = new Set<string>()

async function askTooltip(key: string): Promise<void> {
  if (asking.has(key)) return
  asking.add(key)
  try {
    const res = await api<{ available?: boolean; tooltips?: Record<string, ItemTooltip> }>('GET', `/items/tooltips?q=${encodeURIComponent(key)}`)
    tooltipStore.set((s) => ({ ...s, available: res.available === false ? false : s.available, table: new Map(s.table).set(key, res.tooltips?.[key] ?? null) }))
  } catch {
    // This brain has no such endpoint, or could not be reached just now: show nothing
    tooltipStore.set((s) => ({ ...s, available: false }))
  } finally {
    asking.delete(key)
  }
}

/**
 * An item's tooltip text, the three views apart (holding Shift or Ctrl swaps in another version, it does not add to
 * it). Asked for the first time it is wanted; remembered after.
 */
function TooltipBox({ item }: { item: ItemView }) {
  const { _, t } = useTranslation()
  const key = `${item.id}/${item.meta ?? 0}`
  const { table, available, screen: lastScreen } = tooltipStore.use()
  const tt = table.get(key)
  useEffect(() => {
    if (!tooltipStore.get().table.has(key) && tooltipStore.get().available) void askTooltip(key)
  }, [key])
  if (!available) return <div className="mt-1.5" />
  if (tt === undefined) {
    return (
      <div className="mt-1.5">
        <p className="hint">{_('Loading its tooltip…')}</p>
      </div>
    )
  }
  if (tt === null) {
    return (
      <div className="mt-1.5">
        <p className="hint">{_('In the game there is nothing under its name.')}</p>
      </div>
    )
  }
  const have = SCREENS.filter(([k]) => k === 'tip' || tt[k])
  const screen = have.some(([k]) => k === lastScreen) ? lastScreen : 'tip'
  const lines = tt[screen] ?? []
  return (
    <div className="mt-1.5">
      {have.length > 1 ? (
        <div className="mc-tt-tabs flex gap-1 mb-1" role="tablist" aria-label={_('Which key is held')}>
          {have.map(([k, label]) => (
            <button
              key={k}
              type="button"
              role="tab"
              className="small"
              aria-selected={k === screen}
              onClick={() => tooltipStore.set((s) => ({ ...s, screen: k }))}
            >
              {t(label)}
            </button>
          ))}
        </div>
      ) : null}
      <div
        className="mc-tt py-1.5 px-2.25 [background:rgba(16,0,16,0.94)] border-2 border-[#2d0a62] [outline:1px_solid_#100010] [box-shadow:inset_0_0_0_1px_#5000ff55] rounded-[3px] text-[#d8d8d8] text-md leading-[1.45] whitespace-pre-wrap wrap-anywhere"
        role="tabpanel"
        aria-label={_('Tooltip: {{screen}}', { screen: t(SCREENS.find(([k]) => k === screen)?.[1] ?? '') })}
      >
        <div className="text-white mb-0.75">{shownName(item)}</div>
        {lines.length === 0 ? (
          <div className="text-[#777] italic">
            {screen === 'tip'
              ? _('(With no key held there is nothing under the name; it appears only while holding Shift)')
              : _('(Nothing under the name in this view)')}
          </div>
        ) : (
          lines.map((line, n) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the lines are fixed text in their order
            <Fragment key={n}>
              {line === '---' ? <hr /> : line.trim() === '' ? <div className="h-[0.7em]" /> : <div className="text-[#c6c6c6]">{line}</div>}
            </Fragment>
          ))
        )}
      </div>
      <p className="hint">
        {_(
          'These lines were read from a freshly made sample: charge, stored amounts, experience, binding and the like describe the sample, not the one it has.',
        )}
      </p>
    </div>
  )
}

/** The picked slot's details: a line saying what it is, and under it its tooltip text (what the game shows on hover). */
export function SlotDetail({ slot }: { slot: SlotView | null }) {
  const { _ } = useTranslation()
  const item = slot?.item
  if (!item) return <p className="slot-detail m-0 text-sm wrap-anywhere muted">{_('Click a slot to see what it is.')}</p>
  return (
    <div>
      <p className="slot-detail m-0 text-sm wrap-anywhere">
        <strong>{shownName(item)}</strong>
        {` ×${item.count}`}
        {typeof item.durability === 'number' ? ` · ${_('Durability {{percent}}% left', { percent: Math.round(item.durability * 100) })}` : null}
        <span className="mono muted">{`  ${item.id}${item.meta ? `/${item.meta}` : ''}`}</span>
      </p>
      <TooltipBox item={item} />
    </div>
  )
}
