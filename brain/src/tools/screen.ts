// General GUI actions: opening the GUI of a block (or of something carried), looking at its slots, clicking a slot,
// pressing or setting things in the GUI other than slots, closing it.
// Storing and retrieving (deposit_items / withdraw_items), processing (process_items) and crafting (craft_item) are
// ready-made ways through certain kinds of GUI;
// these are the layer below, for GUIs without a ready-made way: machines never seen before, machines that need a
// button clicked to start, other mods' workbenches,
// and machine settings (the auto output switches, cover tabs, …).
// The body doesn't recognize which mod a GUI belongs to, and what a click does is up to the GUI: controls have the
// names the GUI gave them, passed to the model unchanged and without explanation. Only available while no task is
// running. A screen left open closes by itself when the bot starts something a player does with no screen open (a
// task, opening another screen), and the result of that says so (runTool adds it, whatever the tool).

import { BridgeError } from '../bridge/protocol.ts'
import type { BlockPos, ClientOnlyScreen, Item, ScreenClosed, ScreenControl, ScreenSlot, ScreenState } from '../bridge/protocol.ts'
import { compactJson, cursorFateText, fluidName, formatItem, formatPos, itemKey, nameOf, signText, tankText, turnsText, wornText } from './format.ts'
import { joined, parts } from './parts.ts'
import { itemFilter } from './query.ts'
import { answered, refusal } from './refusals.ts'
import { bool, int, must, num, obj, pos, str } from './schema.ts'
import { USE_SIDES, failIfBusy } from './tasks.ts'
import { fail } from './types.ts'
import type { Tool, ToolContext, ToolResult } from './types.ts'

const SLOTS_SHOWN = 80
/** At most this many controls are listed in the text (data has all of them; the body itself gives at most 200). */
const CONTROLS_SHOWN = 80
/** Above this character length, an unchanged `choice` option list is summarized on follow-up clicks. */
const CHOICE_OPTIONS_TRIM_CHARS = 200
/** Above this many total buttons on a screen, contiguous unchanged buttons on a panel are summarized on follow-up clicks. */
const BUTTONS_TRIM_COUNT = 8

const seenScreens = new WeakMap<object, Map<string, ScreenState>>()
const screenCallerKey = (ctx: Pick<ToolContext, 'botName' | 'line' | 'helper' | 'routine'>): string =>
  `${ctx.botName}\0${ctx.routine ?? ctx.helper ?? ctx.line ?? ''}`

function getSeenScreen(ctx: ToolContext): ScreenState | undefined {
  return seenScreens.get(ctx.bridge.root)?.get(screenCallerKey(ctx))
}

/** Records a newly opened/inspected screen for this caller, or clears all callers for this bot when closed. */
export function rememberSeenScreen(ctx: ToolContext, state: ScreenState | undefined): void {
  if (!state || state.open !== true) {
    clearSeenScreensForBot(ctx)
    return
  }
  const root = ctx.bridge.root
  let map = seenScreens.get(root)
  if (!map) {
    map = new Map()
    seenScreens.set(root, map)
  }
  map.set(screenCallerKey(ctx), state)
}

/** Clears every caller's remembered open screen for this bot. */
export function clearSeenScreensForBot(ctx: Pick<ToolContext, 'bridge' | 'botName'>): void {
  const map = seenScreens.get(ctx.bridge.root)
  if (!map) return
  const prefix = `${ctx.botName}\0`
  for (const k of [...map.keys()]) if (k.startsWith(prefix)) map.delete(k)
}

function sameStrings(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

// Case matters: only what JS writes for a number (NaN, Infinity, 1e-7) counts, and "infinity" written by a GUI is
// text
const NUMBER_TEXT = /^(-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?|NaN|-?Infinity)$/

/**
 * Showing read-only numeric text: integers as they are (large ones lose no digits), other decimals cut to three
 * places, smaller nonzero numbers with three significant digits, and only NaN means there is no value.
 */
function numberText(raw: string): string {
  const t = raw.trim()
  if (/^-?\d+$/.test(t)) return t
  const n = Number(t)
  if (Number.isNaN(n)) return 'no value now'
  if (!Number.isFinite(n)) return String(n)
  // Cut instead of rounding: progress 0.9996 is still a little short, and written as 1 the model would take this
  // round for finished
  return String(Number(Math.abs(n) >= 0.001 ? String(n).replace(/(\.\d{3})\d+/, '$1') : n.toPrecision(3)))
}

/**
 * How a control looks now: kind, current value, and a mark when it is only for display. Its name is the one the GUI
 * gave it, unchanged.
 */
function controlLine(c: ScreenControl, prev?: ScreenControl): string {
  const shown = (v: unknown): string => (typeof v === 'string' ? JSON.stringify(v) : compactJson(v, 120))
  const fixed = c.readOnly === true ? ', display only' : ''
  switch (c.kind) {
    case 'switch':
      return `- ${c.key} [switch${fixed}]: ${c.value === true ? 'on' : c.value === false ? 'off' : shown(c.value)}`
    case 'panel':
      return `- ${c.key} [panel]: ${c.open === true ? 'open (its slots are among the slots above)' : 'closed'}`
    case 'fluid': {
      const holds = c.fluid !== undefined && (c.amount ?? 0) > 0 ? `${c.amount}${typeof c.capacity === 'number' ? ` of ${c.capacity}` : ''} mB ${fluidName(c.fluid, c.name)} [fluid ${c.fluid}]` : `empty${typeof c.capacity === 'number' ? ` (holds up to ${c.capacity} mB)` : ''}`
      // When clicked with a container in hand: whether it can be filled from it or emptied into it
      const ways = [c.drains === true ? 'gives to' : '', c.fills === true ? 'takes from' : ''].filter(Boolean)
      const hand = c.phantom === true ? 'a setting, holds no real fluid' : ways.length > 0 ? `${ways.join(' and ')} a fluid container on your cursor` : 'not worked with a container'
      return `- ${c.key} [fluid slot]: ${holds}; ${hand}${c.cursorFillableMb !== undefined ? `; one cursor container can accept ${c.cursorFillableMb} mB of this fluid now (native simulation)` : ''}`
    }
    case 'item':
      return `- ${c.key} [slot the screen keeps for itself]: ${c.item ? `shows ${formatItem({ id: c.item.id, meta: c.item.meta ?? 0, count: c.item.count, ...(c.item.name ? { name: c.item.name } : {}) })}` : 'empty'}; use_control clicks it with what your cursor holds (click_slot on one of your own slots picks an item up first)`
    case 'choice': {
      const options = c.options && c.options.length > 0 ? c.options.join(', ') : ''
      const unchangedOptions =
        options.length > CHOICE_OPTIONS_TRIM_CHARS &&
        prev?.kind === 'choice' &&
        sameStrings(c.options, prev.options) &&
        (c.more ?? 0) === (prev.more ?? 0)
      if (unchangedOptions) {
        const total = (c.options?.length ?? 0) + (typeof c.more === 'number' && c.more > 0 ? c.more : 0)
        return `- ${c.key} [choice${fixed}]: ${shown(c.value)} (${total} options unchanged; open_screen lists them)${c.label ? ` (${c.label})` : ''}`
      }
      return `- ${c.key} [choice${fixed}]: ${shown(c.value)}${options ? ` of ${options}` : ''}${typeof c.more === 'number' && c.more > 0 ? `, … and ${c.more} more not listed` : ''}${c.label ? ` (${c.label})` : ''}`
    }
    case 'text':
      // Display-only text is often a number the GUI turned into text (how far GregTech's current round is:
      // 0.11333333333333333, and when idle 0/0 is NaN)
      if (c.readOnly === true && typeof c.value === 'string' && NUMBER_TEXT.test(c.value.trim())) {
        return `- ${c.key} [number${fixed}]: ${numberText(c.value)}`
      }
      return `- ${c.key} [${c.kind}${fixed}]: ${shown(c.value)}`
    case 'number':
      return `- ${c.key} [${c.kind}${fixed}]: ${shown(c.value)}`
    case 'button':
      return `- ${c.key} [button]${c.label ? `: "${c.label}"` : ''}`
    case 'circuit':
      return `- ${c.key} [programmed circuit]: ${c.value === 0 ? 'none' : shown(c.value)}; use_control with value 0 (none) or 1–24 sets it`
    case 'value':
      return `- ${c.key} [shown value${c.type ? `, ${c.type}` : ''}]: ${shown(c.value)}`
    default:
      return `- ${c.key} [${c.kind}${c.type ? `, ${c.type}` : ''}${c.unreadable === true ? ', unreadable' : ''}]`
  }
}

function visibleControls(all: readonly ScreenControl[]): ScreenControl[] {
  // The read-only ghostCircuitIndex next to GregTech's circuit slot is always the circuit number minus one: the
  // circuit control already has the number, and listing this too would make the model believe there are two settings.
  // It is only left out when a circuit control with a readable number on the same panel is really listed in the text;
  // when the circuit can't be read or was cut off beyond 80, this is the only number the model can see
  const ghost = (c: ScreenControl) => c.readOnly === true && c.key.split(':')[0] === 'ghostCircuitIndex'
  const circuitShown = (list: readonly ScreenControl[], at: string | undefined) => list.some((o) => o.kind === 'circuit' && o.panel === at && typeof o.value === 'number' && o.unreadable !== true)
  const hidden = new Set(all.filter((c) => ghost(c) && circuitShown(all, c.panel)))
  for (;;) {
    const shown = all.filter((c) => !hidden.has(c)).slice(0, CONTROLS_SHOWN)
    const kept = [...hidden].filter((c) => !circuitShown(shown, c.panel))
    if (kept.length === 0) break
    for (const c of kept) hidden.delete(c)
  }
  return all.filter((c) => !hidden.has(c))
}

/** What the GUI has besides slots, listed by the panel it is on. */
function controlLines(all: readonly ScreenControl[], prevAll?: readonly ScreenControl[]): string[] {
  const controls = visibleControls(all)
  const prevById = new Map<string, ScreenControl>()
  if (prevAll) {
    for (const p of visibleControls(prevAll)) prevById.set(`${p.panel ?? ''}\0${p.key}`, p)
  }
  const trimButtons = prevAll !== undefined && controls.filter((c) => c.kind === 'button').length > BUTTONS_TRIM_COUNT
  const lines: string[] = [`Its controls besides slots (${controls.length}; use_control works them by name):`]
  let panel: string | undefined
  let unchangedButtons: ScreenControl[] = []
  const flushButtons = (): void => {
    if (unchangedButtons.length === 0) return
    if (unchangedButtons.length === 1) lines.push(controlLine(unchangedButtons[0]!))
    else lines.push(`- (${unchangedButtons.length} buttons unchanged; open_screen lists them)`)
    unchangedButtons = []
  }
  for (const c of controls.slice(0, CONTROLS_SHOWN)) {
    if (c.panel !== panel) {
      flushButtons()
      panel = c.panel
      if (panel !== undefined) lines.push(`on panel "${panel}":`)
    }
    const prev = prevById.get(`${c.panel ?? ''}\0${c.key}`)
    if (trimButtons && c.kind === 'button' && prev?.kind === 'button' && (c.label ?? '') === (prev.label ?? '')) {
      unchangedButtons.push(c)
      continue
    }
    flushButtons()
    lines.push(controlLine(c, prev))
  }
  flushButtons()
  if (controls.length > CONTROLS_SHOWN) lines.push(`- … and ${controls.length - CONTROLS_SHOWN} more controls not shown`)
  return lines
}
/**
 * A GUI often appears a moment after opening (especially those opened with an item): when it isn't there yet, look
 * again after a short while, at most this many times.
 * That way one open_screen returns the GUI, and the model needn't make another call to "look again".
 */
export const SCREEN_SETTLE_TRIES = 8
export const SCREEN_SETTLE_MS = 200

function stack(item: Item): string {
  const name = nameOf(item)
  return `${item.count ?? 1}× ${name ? `${name} ` : ''}[${itemKey({ id: item.id, meta: item.meta ?? 0 })}]${item.fluidContainer ? ` {container: ${tankText(item.fluidContainer)}}` : ''}`
}

/**
 * Adjacent empty slots are merged into a stretch ("slots 3–8: empty"), and those with something in them get a line
 * each.
 */
function slotLines(slots: readonly ScreenSlot[], note: (s: ScreenSlot) => string): string[] {
  const lines: string[] = []
  // Consecutive empty slots of the same kind (the same description) are merged into one line
  let empty: number[] = []
  let emptyTag = ''
  const flush = (): void => {
    if (empty.length === 0) return
    lines.push(empty.length === 1 ? `- slot ${empty[0]}${emptyTag}: empty` : `- slots ${empty[0]}–${empty.at(-1)}${emptyTag}: empty (${empty.length})`)
    empty = []
  }
  for (const s of slots) {
    const tag = note(s)
    if (!s.item && !(tag && s.takesNothing === true && s.role === undefined)) {
      if (empty.length > 0 && (s.slot !== empty.at(-1)! + 1 || tag !== emptyTag)) flush()
      emptyTag = tag
      empty.push(s.slot)
      continue
    }
    flush()
    lines.push(`- slot ${s.slot}${tag}: ${s.item ? stack(s.item) : 'empty'}`)
  }
  flush()
  return lines
}

/** What a GregTech machine's slots are for (the body recognizes them by their place in the machine). */
const ROLE_TAGS: Record<string, string> = {
  input: ' (INPUT)',
  output: ' (OUTPUT: products appear here)',
  special: ' (SPECIAL: the one extra item some recipes read, such as a mold or a data stick; not an input slot)',
  battery: ' (BATTERY: a battery that powers the machine or that it charges; not an input slot)',
  circuit: ' (the programmed-circuit setting)',
}

/**
 * Counts the slots by purpose: how many input slots, how many output slots, … (consecutive numbers written as a
 * stretch).
 */
function roleSummary(slots: readonly ScreenSlot[], circuitControl: boolean): string | undefined {
  const by = Map.groupBy(slots.filter((s) => s.role), (s) => s.role!)
  if (by.size === 0) return undefined
  const span = (n: number[]): string => (n.length === 1 ? `slot ${n[0]}` : n.at(-1)! - n[0]! === n.length - 1 ? `slots ${n[0]}–${n.at(-1)}` : `slots ${n.join(', ')}`)
  const order = ['input', 'output', 'special', 'battery', 'circuit']
  const uses = [...by].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0])).map(([role, its]) => `${its.length} ${role} (${span(its.map((s) => s.slot))})`)
  return `Of these, by what the machine uses them for: ${uses.join(', ')}.${circuitControl && !by.has('circuit') ? ' The programmed circuit is not one of them: it is a setting of its own (the [programmed circuit] control below), so it takes no input slot.' : ''}`
}

/** A thing's name and id (for the sentences on what a slot accepts). */
function kindName(t: { id: string; meta?: number; name?: string }): string {
  return `${nameOf(t) ?? t.id} [${itemKey(t)}]`
}

/**
 * Where the GUI draws its own slots: by row (y) from top to bottom, each row from left to right, with consecutive
 * numbers 18 pixels apart merged into a stretch.
 * Players recognize slots by position: a row of the part builder is a pattern slot, a material slot and two output
 * slots, and nothing comes out when the wrong row is filled.
 * GUIs that lay out their slots themselves (GregTech's) have no positions, and nothing is written.
 */
function layoutLine(slots: readonly ScreenSlot[]): string | undefined {
  const placed = slots.filter((s): s is ScreenSlot & { x: number; y: number } => typeof s.x === 'number' && typeof s.y === 'number')
  if (placed.length < 2) return undefined
  const rows = [...Map.groupBy(placed, (s) => s.y)]
    .sort((a, b) => a[0] - b[0])
    .map(([y, row]) => {
      row.sort((a, b) => a.x - b.x)
      const runs: string[] = []
      for (let i = 0; i < row.length; ) {
        let j = i
        while (j + 1 < row.length && row[j + 1]!.slot === row[j]!.slot + 1 && row[j + 1]!.x - row[j]!.x === 18) j++
        runs.push(j > i ? `${row[i]!.slot}–${row[j]!.slot} (x ${row[i]!.x}–${row[j]!.x})` : `${row[i]!.slot} (x ${row[i]!.x})`)
        i = j + 1
      }
      return `y ${y}: ${runs.join(', ')}`
    })
  return `Where the screen draws them (pixels from its top left; rows top to bottom, each left to right, slot numbers): ${rows.join('; ')}`
}

/**
 * How the GUI looks now: its own slots (input, output, display-only) and those of your inventory listed separately,
 * with items by display name.
 */
/** What a screen a player's client draws by itself is for, and what closing it does: by the screen's name. */
const DRAWN_NOTES: Record<string, string> = {
  SignEditor: 'A sign\'s editor: use_control with value sets a line (at most 15 characters), and close_screen writes the lines on the sign. It opens once, as the sign is placed.',
  BookEditor: 'A book and quill: use_control with value sets a page (at most 256 characters, "\\n" breaks a line; the empty page after the last adds one) or the title; close_screen writes the pages and leaves the book open to more writing; pressing "sign" finishes it.',
}

export function formatScreen(state: ScreenState, previous?: ScreenState): string {
  if (state.open !== true) return 'No screen is open right now.'
  const prev = previous?.open === true && previous.screen === state.screen && previous.drawn === state.drawn ? previous : undefined
  if (state.drawn === true) {
    const controls = state.controls ?? []
    return joined(
      '\n',
      `Screen "${state.screen ?? 'unknown'}" is open. It has no slots: a player's game draws it by itself.`,
      DRAWN_NOTES[state.screen ?? ''],
      controls.length > 0 && controlLines(controls, prev?.controls),
    )
  }
  const slots = [...(state.slots ?? [])].sort((a, b) => a.slot - b.slot)
  const theirs = slots.filter((s) => s.own !== true)
  const mine = slots.filter((s) => s.own === true)
  const prevSlots = prev ? [...(prev.slots ?? [])].sort((a, b) => a.slot - b.slot) : undefined
  const prevTheirs = prevSlots?.filter((s) => s.own !== true)
  const prevMine = prevSlots?.filter((s) => s.own === true)
  // The slot's kind in the code (its class name) is written unchanged in front: it often says what the slot is for
  // (SlotPattern, SlotOnlyTake)
  const tag = (s: ScreenSlot): string =>
    (s.class !== undefined ? ` [${s.class}]` : '') +
    (s.role !== undefined && ROLE_TAGS[s.role] !== undefined
      ? ROLE_TAGS[s.role]!
      : s.ghost === true
        ? ' (display only: nothing real in it, e.g. a programmed-circuit setting)'
        : s.takesNothing === true
          ? ' (OUTPUT: products appear here, nothing can be put in)'
          : s.takes !== undefined
            ? ` (takes only some things; of what you carry: ${s.takes.length > 0 ? s.takes.map(kindName).join(', ') : 'none'}${(s.accepts ?? []).length > 0 ? `; it takes e.g. ${s.accepts!.map(kindName).join(', ')}` : ''})`
            : '')
  const controls = state.controls ?? []
  const layout = layoutLine(theirs.slice(0, SLOTS_SHOWN))
  const prevLayout = prevTheirs ? layoutLine(prevTheirs.slice(0, SLOTS_SHOWN)) : undefined
  const mineLines = mine.map((s) => `- slot ${s.slot}: ${s.item ? stack(s.item) : 'empty'}`)
  const prevMineLines = prevMine?.map((s) => `- slot ${s.slot}: ${s.item ? stack(s.item) : 'empty'}`)
  const mineUnchanged = mine.length > 0 && prevMineLines !== undefined && sameStrings(mineLines, prevMineLines)
  return joined(
    '\n',
    `Screen "${state.screen ?? 'unknown'}" is open${typeof state.slotCount === 'number' ? ` (${state.slotCount} slots in all)` : ''}.`,
    theirs.length > 0
      ? parts(
          `Its slots (${theirs.length}):`,
          roleSummary(theirs, controls.some((c) => c.kind === 'circuit')),
          slotLines(theirs.slice(0, SLOTS_SHOWN), tag),
          theirs.length > SLOTS_SHOWN && `- … and ${theirs.length - SLOTS_SHOWN} more slots not shown`,
          layout !== prevLayout ? layout : undefined,
        )
      : `It has no slots of its own${controls.length > 0 ? '' : ', and lists no other controls (a screen whose buttons are not listed cannot be pressed from here)'}.`,
    controls.length > 0 && controlLines(controls, prev?.controls),
    mine.length === 0
      ? 'Your own inventory is empty.'
      : mineUnchanged
        ? `Your own inventory: unchanged (${mine.length} occupied ${mine.length === 1 ? 'slot' : 'slots'}; open_screen lists them).`
        : ['Your own inventory (only the slots holding something):', ...mineLines],
    state.cursor ? `On your cursor (picked up, not put down yet): ${stack(state.cursor)}. Clicking a slot puts it down; closing the screen sends it back to your inventory.` : 'Nothing on your cursor.',
  )
}

/**
 * A GUI that is drawn only in a mod's client (the quest book) doesn't exist on the server and can't be opened. Say
 * clearly what it is and which tool does what its buttons do.
 * The body gives protocol method names (quest.submit, …), which are replaced here by the tools that do these things.
 */
export function clientOnlyText(c: ClientOnlyScreen): string {
  const methods = c.instead ?? []
  const tools = methods.some((m) => m.startsWith('quest.'))
    ? 'quest_book does what its buttons do (submit: Detect/Submit, tick: a checkbox, claim: Claim, with "choice" for a reward to pick); get_quest and find_quests show what is in it and your progress (give your own name as "player")'
    : methods.length > 0
      ? `what its buttons do is done by the body's ${methods.join(', ')}`
      : 'nothing else does what its buttons do'
  return `No screen opened, and none will: ${c.screen} is a screen drawn only by the game client, and the game server has no such screen to open. Instead, ${tools}.`
}

/** The body refusing a GUI action, put so that the model knows what to do next. */
const screenRefusal = refusal({
  busy: 'A task of yours is still running: screens can only be used while you have no task. Wait for it to end (or cancel_task), then try again.',
  block_busy: (why) => `Not opened: ${why}. Blocks with a screen are used in turns; without failIfBusy this waits for yours.`,
  out_of_reach: (why) => `That block is out of reach (${why}). Walk next to it first (go_to), then open it.`,
  unreachable: (why) => `Not opened: could not walk there (${why}).`,
  stuck: (why) => `Not opened: got stuck walking there (${why}).`,
  no_material: 'You do not carry that item, so its screen cannot be opened.',
})

/**
 * The body refusing to "press or set a control": its own words already say which case it is (no such control, an
 * ambiguous name, display only, not a value that can be set); add how to look again.
 */
function controlRefusal(e: unknown): ToolResult | undefined {
  // No GUI is open at all: open_screen first
  if (e instanceof BridgeError && e.code !== 'denied' && /no screen is open/i.test(e.message)) return fail('No screen is open: open_screen opens one and lists its controls.')
  const wrong = (why: string): string => `Not done: ${why}. open_screen without arguments lists the controls of the open screen with their kinds and values.`
  return refusal({
    denied: (why) => `Not changed: ${why}. A control marked "display only" shows a state and takes no change.`,
    bad_request: wrong,
    invalid: wrong,
  })(e)
}

/**
 * How long a tool that opens a block's screen waits for the bot's turn at it, and how long one request to the body
 * waits (the body keeps the bot's place while it is asked again).
 */
export const screenTurns = { waitMs: 90_000, sliceMs: 4000 }

/**
 * Sends "open" and waits for the screen: first for the bot's turn at the block when someone else holds it (unless
 * failIfBusy), then, when the screen hasn't appeared yet, looks again after a short while, and once it appears that
 * is it. A state with "waiting" means the turn did not come in time.
 */
async function opened(ctx: ToolContext, target: Parameters<ToolContext['bridge']['screenOpen']>[1], opts: { failIfBusy?: boolean } = {}): Promise<ScreenState> {
  const until = Date.now() + screenTurns.waitMs
  let state: ScreenState
  for (;;) {
    const left = until - Date.now()
    const slice = Math.max(1, Math.min(screenTurns.sliceMs, left))
    // Walk into reach when opening a block or an entity; only a block is used in turns
    const walks = typeof target.x === 'number' || target.entity !== undefined
    const waits = typeof target.x === 'number' && opts.failIfBusy !== true
    state = await ctx.bridge.screenOpen(ctx.botName, {
      ...target,
      ...(walks ? { walkMs: slice } : {}),
      ...(waits ? { waitMs: slice } : opts.failIfBusy === true ? { failIfBusy: true } : {}),
    })
    if (state.walking === undefined && state.waiting === undefined) break
    if (Date.now() >= until || ctx.signal?.aborted === true) return state
  }
  for (let n = 0; n < SCREEN_SETTLE_TRIES && state.open !== true && !state.clientOnly; n++) {
    await new Promise((resolve) => setTimeout(resolve, SCREEN_SETTLE_MS))
    state = await ctx.bridge.screenLook(ctx.botName)
  }
  return state
}

/** The result when no screen came of opening. */
function notOpened(state: ScreenState): ToolResult {
  if (state.clientOnly) return { content: clientOnlyText(state.clientOnly), data: state }
  if (state.walking) {
    return {
      content: `Not opened: could not reach ${formatPos(state.walking)} within ${Math.round(screenTurns.waitMs / 1000)} s.`,
      data: state,
      isError: true,
    }
  }
  if (state.waiting) {
    const w = state.waiting
    return {
      content: `Not opened: after ${Math.round(screenTurns.waitMs / 1000)} s it is still not your turn at ${formatPos(w)}${typeof w.place === 'number' && w.place > 0 ? ` (place ${w.place} in line)` : ''}: ${turnsText(w) || 'someone holds it'}. You have left the line. A task that works the block (deposit_items, withdraw_items, process_items) waits for its turn as long as it takes.`,
      data: state,
      isError: true,
    }
  }
  return { content: `No screen opened: after asking for it, it was looked for ${SCREEN_SETTLE_TRIES} more times over ${(SCREEN_SETTLE_TRIES * SCREEN_SETTLE_MS) / 1000} s and none appeared. That block (or item) opens no screen this way.`, data: state }
}

const shown = (state: ScreenState, previous?: ScreenState): ToolResult => ({
  content: state.lapsed ? `${formatScreen(state, previous)}\nWhat is in it includes products of ${state.lapsed.bot}, whose claim lapsed because they sat untouched: they are not yours.` : formatScreen(state, previous),
  data: state,
  keepWhole: true,
})

function shownFresh(ctx: ToolContext, state: ScreenState): ToolResult {
  rememberSeenScreen(ctx, state)
  return shown(state)
}

function shownAfterAction(ctx: ToolContext, state: ScreenState, oneShot: boolean): ToolResult {
  if (oneShot) {
    clearSeenScreensForBot(ctx)
    return shown(state)
  }
  const prev = getSeenScreen(ctx)
  rememberSeenScreen(ctx, state)
  return shown(state, prev)
}

/** The click that opens a block's screen, as open_screen takes it and as the tools that open one for themselves do. */
type BlockOpening = { at?: BlockPos; side?: string; sneak?: boolean; failIfBusy?: boolean }
const OPENING = {
  side: str('With "at": the face to click (walks in front of it first).', { enum: USE_SIDES }),
  sneak: bool('Use while sneaking.'),
  failIfBusy,
}
/** "at" for a tool that works on the open screen: given, the tool opens that block's screen itself and closes it after. */
const OPEN_FOR_THIS = { at: pos('A block whose screen to open for this, in place of the open screen.'), ...OPENING }

const badOpening = (i: BlockOpening & { hit?: unknown }): ToolResult | undefined =>
  i.at === undefined && (i.side !== undefined || i.hit !== undefined || i.sneak === true) ? fail('"side", "hit" and "sneak" say how to click a block: give the block as "at".') : undefined

const blockTarget = (i: BlockOpening) => ({ ...i.at!, ...(i.side !== undefined ? { side: i.side } : {}), ...(i.sneak === true ? { sneak: true } : {}) })

/**
 * One action on a screen, as use_control and click_slot do it. Without "at": on the screen that is open. With "at":
 * that block's screen is opened for it (the body closes another that was open), the action is done, and the screen
 * is closed again; the result shows the screen as it was after the action.
 */
async function onScreen(ctx: ToolContext, i: BlockOpening, action: () => Promise<ToolResult>, refused: (e: unknown) => ToolResult | undefined = screenRefusal): Promise<ToolResult> {
  const bad = badOpening(i)
  if (bad) return bad
  if (i.at === undefined) return answered(action, refused)
  return answered(async () => {
    const state = await opened(ctx, blockTarget(i), i)
    if (state.open !== true) return notOpened(state)
    clearSeenScreensForBot(ctx)
    // What the action refuses is still its answer; the screen opened for it is closed either way
    const done = await answered(action, refused)
    const left = (done.data as ScreenState | undefined)?.open === false ? undefined : await ctx.bridge.screenClose(ctx.botName)
    clearSeenScreensForBot(ctx)
    const closing = left === undefined ? '' : joined('; ', 'The screen was closed again', cursorFateText(left.cursor)) + '.'
    return { ...done, content: joined('\n', done.isError === true ? `${done.content}\nThe screen that opened:\n${formatScreen(state)}` : done.content, closing) }
  }, screenRefusal)
}

const ENTITY_TARGET = obj({ uuid: must(str()), dim: must(int()) }, 'The entity to right-click, from list_entities; mutually exclusive with "at". With "item", clicked holding it.')

export const openScreen: Tool = {
  name: 'open_screen',
  description:
    'Open the screen of a block (any block with a screen, of any mod), of an entity (a villager\'s trades) or of an item you carry, walking into reach first if needed, and see its slots and other controls. A block is used in turns: this waits for yours, and it is yours while its screen is open. Which face is clicked, and whether sneaking, can change which screen opens (a cover on a machine\'s face has its own). Without arguments: the screen you already have open, as it is now. Works only while you have no task running. Details: screens manual.',
  inputSchema: obj({
    at: pos('The block to open.'),
    entity: ENTITY_TARGET,
    item: str('Held item to use, "mod:name/meta": with "at", click that block; alone, use in air.'),
    side: OPENING.side,
    hit: obj({ x: must(num(undefined, { min: 0, max: 1 })), y: must(num(undefined, { min: 0, max: 1 })), z: must(num(undefined, { min: 0, max: 1 })) }, 'With "at": the point to click, each 0 to 1 from the block\'s lowest corner.'),
    sneak: OPENING.sneak,
    failIfBusy,
  }),
  async run(ctx: ToolContext, i: { at?: { x: number; y: number; z: number }; entity?: { uuid: string; dim: number }; item?: string; side?: string; hit?: { x: number; y: number; z: number }; sneak?: boolean; failIfBusy?: boolean }) {
    // Without any arguments: look at the GUI that is already open (one that appears a little while after a click, or
    // a machine that has been working for a while)
    const how = { ...(i.side !== undefined ? { side: i.side } : {}), ...(i.hit !== undefined ? { hit: i.hit } : {}), ...(i.sneak === true ? { sneak: true } : {}) }
    if (i.at === undefined && (i.side !== undefined || i.hit !== undefined)) return fail('"side" and "hit" say how to click a block: give the block as "at".')
    if (i.entity !== undefined && i.at !== undefined) return fail('"entity" and "at" are mutually exclusive: a screen opens on one thing.')
    if (i.at === undefined && i.entity === undefined && i.item === undefined) return answered(async () => shownFresh(ctx, await ctx.bridge.screenLook(ctx.botName)), screenRefusal)
    const item = i.item === undefined ? undefined : itemFilter(ctx.packdata?.items, i.item, 'item')
    if (item && 'error' in item) return fail(item.error)
    const target = { ...i.at, ...(i.entity ? { entity: i.entity } : {}), ...(item ? { item } : {}), ...how }
    return answered(async () => {
      const state = await opened(ctx, target, i)
      return state.open === true ? shownFresh(ctx, state) : notOpened(state)
    }, screenRefusal)
  },
}

/** What closing the screen did: a sign's editor wrote its lines, a book its pages. */
export function closedText(closed: ScreenClosed): string {
  const text = closingText(closed)
  const fate = cursorFateText(closed.cursor)
  return fate ? `${text} ${fate[0]!.toUpperCase()}${fate.slice(1)}.` : text
}

function closingText(closed: ScreenClosed): string {
  if (closed.sign) return `The screen is closed. The sign at ${formatPos(closed.sign)} now reads ${signText(closed.sign.text) ?? '(it could not be read back)'}.`
  if (closed.book) {
    if (closed.book.written === true) return `The screen is closed. The book now holds ${closed.book.pages ?? 0} page(s); it is still a book and quill.`
    return closed.book.notHeld === true ? 'The screen is closed. Nothing was written: the book and quill was no longer in your hand.' : 'The screen is closed. No page was changed.'
  }
  return 'The screen is closed.'
}

export const clickSlot: Tool = {
  name: 'click_slot',
  description:
    'Click one slot of the open screen, exactly as a player would, and see the screen afterwards. Shift-click moves the whole stack to the other side: from your slots to where the screen wants it (a machine\'s input, a furnace\'s fuel slot), from its slots to your inventory. With "at": on that block\'s screen, opened for this click and closed after it.',
  inputSchema: obj({
    slot: must(int('The slot number, as open_screen lists it.', { min: 0 })),
    right: bool('true: right click (pick up half, or put down one). Default: left click.'),
    shift: bool('true: hold Shift (move the whole stack to the other side).'),
    ...OPEN_FOR_THIS,
  }),
  run: (ctx: ToolContext, i: { slot: number; right?: boolean; shift?: boolean } & BlockOpening) =>
    onScreen(ctx, i, async () => shownAfterAction(ctx, await ctx.bridge.screenClick(ctx.botName, { slot: i.slot, ...(i.right === true ? { button: 1 } : {}), ...(i.shift === true ? { shift: true } : {}) }), i.at !== undefined)),
}

export const useControl: Tool = {
  name: 'use_control',
  description:
    'Work a control of the open screen that is not a slot, by the name open_screen lists it under (the screen\'s own). Without "value" it is pressed, as a player\'s click does: a switch flips, a panel opens or closes, a button acts, a fluid slot fills or empties the fluid container on your cursor. With "value" it is set: a switch (true/false), a number, a text, a choice. This changes the machine\'s settings, and they stay. Shows the screen afterwards. With "at": on that block\'s screen, opened for this and closed after it.',
  inputSchema: obj({
    key: must(str('Its name as listed; the part before ":" alone works when unique.', { maxLength: 200 })),
    panel: str('Its panel, when two controls share a name.', { maxLength: 200 }),
    value: str('Set it to this instead of pressing.', { maxLength: 256 }),
    right: bool('Press with a right click.'),
    shift: bool('Press holding Shift.'),
    ...OPEN_FOR_THIS,
  }),
  async run(ctx: ToolContext, i: { key: string; panel?: string; value?: string; right?: boolean; shift?: boolean } & BlockOpening) {
    const which = { key: i.key.trim(), ...(i.panel !== undefined && i.panel.trim().length > 0 ? { panel: i.panel.trim() } : {}) }
    if (i.value !== undefined && (i.right === true || i.shift === true)) return fail('"right" and "shift" are for pressing; with "value" the control is set, not pressed.')
    return onScreen(ctx, i, async () => {
      if (i.value !== undefined) {
        // The argument check turned values such as true and 5 into strings: hand them to the body as what they are (a
        // switch wants true or false, a number wants a number, text and options want text)
        const text = i.value
        const value = text === 'true' ? true : text === 'false' ? false : /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : text
        // typed is the value as written, sent when turning it into a number lost that (a sign's line "007" is not 7)
        return shownAfterAction(ctx, await ctx.bridge.screenSet(ctx.botName, { ...which, value, ...(String(value) === text ? {} : { typed: text }) }), i.at !== undefined)
      }
      const pressed = shownAfterAction(ctx, await ctx.bridge.screenPress(ctx.botName, { ...which, ...(i.right === true ? { button: 1 } : {}), ...(i.shift === true ? { shift: true } : {}) }), i.at !== undefined)
      return (pressed.data as ScreenState).open !== true ? closedBy(ctx, pressed) : pressed
    }, controlRefusal)
  },
}

/**
 * Some buttons close the GUI when pressed (putting on the backpack being held, taking it off the back). Once that mod
 * is done (taking off a backpack waits 0.2 seconds by itself), say what is being worn now.
 */
export const AFTER_CLOSE_MS = 500

async function closedBy(ctx: ToolContext, pressed: ToolResult): Promise<ToolResult> {
  await new Promise((resolve) => setTimeout(resolve, AFTER_CLOSE_MS))
  const status = await ctx.bridge.botStatus(ctx.botName)
  const worn = (status.worn ?? []).map((w) => `- ${wornText(w)}`)
  return {
    ...pressed,
    content: [`Pressed; the screen closed with it. What you wear outside the armor slots now:`, ...(worn.length > 0 ? worn : ['- nothing']), `Your inventory has ${status.freeSlots ?? '?'} free slots (get_status lists it).`].join('\n'),
  }
}

export const closeScreen: Tool = {
  name: 'close_screen',
  description: 'Close the screen you have open: a sign\'s lines and a book\'s pages are written, and what is on your cursor goes back to your inventory (dropped at your feet if it does not fit). Starting a task or opening another screen closes it the same way.',
  inputSchema: obj({}),
  async run(ctx: ToolContext) {
    return answered(async () => {
      const closed = await ctx.bridge.screenClose(ctx.botName)
      clearSeenScreensForBot(ctx)
      return closedText(closed)
    }, screenRefusal)
  },
}
