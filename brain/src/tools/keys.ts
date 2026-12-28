// The player's keyboard: pressing a key a mod adds (press_key), and holding movement keys for a while (hold_keys).
// The body is a fake player inside the server without a client; what a mod does on the client for a key, or for
// "holding jump", the body does following that mod's client code (bot.key and the hold task in
// docs/PROTOCOL.md). What a press leads to is up to that mod: here only the visible changes are told as they are
// (which GUI opened, which values changed in the data of what it wears,
// what the game said), without explaining what any value means.

import type { KeyInfo, KeyPressResult } from '../bridge/protocol.ts'
import { answered, refusal } from './refusals.ts'
import { clientOnlyText, formatScreen, rememberSeenScreen } from './screen.ts'
import { bool, must, num, obj, str } from './schema.ts'
import { queue, startTask } from './tasks.ts'
import type { Tool, ToolContext, ToolResult } from './types.ts'

/** A key as one line: its name, what the game's Controls settings call it, which mod it belongs to. */
function keyLine(k: KeyInfo): string {
  return `- ${k.key}${k.name ? ` "${k.name}"` : ''}${k.category ? ` (${k.category})` : ''}`
}

const keyList = (ctx: ToolContext): Promise<ToolResult> => answered(async () => {
  const { keys = [], clientOnly = [] } = await ctx.bridge.botKeys()
  // Keys that only open a GUI on the client (the quest book's key) can't be pressed; say clearly what to use for what
  // they do
  const others = clientOnly.map(
    (c) => `- ${c.key ?? ''}${c.keyName ? ` "${c.keyName}"` : ''}: only opens ${c.screen} in a game client; there is nothing to press here. ${clientOnlyText(c).replace(/^.*?Instead, /, 'Instead, ')}`,
  )
  const tail = others.length > 0 ? ['Keys of a game client that only open a screen the server does not have:', ...others] : []
  if (keys.length === 0) return { content: ['No mod on this server adds a key the body can press.', ...tail].join('\n'), data: { keys, clientOnly } }
  return { content: [`The keys mods add here that you can press (press_key with "key"):`, ...keys.map(keyLine), ...tail].join('\n'), data: { keys, clientOnly } }
}, refusal({ unknown_method: 'The body on the game server is older than mod keys: it has no keys to press.' }))

/** The visible changes after pressing a key. */
export function formatKeyPress(r: KeyPressResult, sneak: boolean): string {
  const lines = [`Pressed ${r.key}${sneak ? ' while sneaking' : ''}.`]
  const changed = r.changed ?? []
  if (changed.length > 0) {
    const text = (v: string | undefined, gone: string): string => (v === undefined ? gone : v)
    lines.push(`What you wear changed: ${changed.map((c) => `${c.slot}: ${c.key === '' ? 'the thing itself' : c.key} ${text(c.was, '(none)')} → ${text(c.now, '(gone)')}`).join(', ')}`)
  }
  if ((r.said ?? []).length > 0) lines.push(`The game said: ${r.said!.join(' | ')}`)
  if (r.screen) lines.push(r.screen.open === true ? formatScreen(r.screen) : 'The screen that was open is closed now.')
  if (lines.length === 1) lines.push('Nothing visible changed: no screen opened, nothing you wear changed, the game said nothing. What a key does depends on what you wear and hold, whether you sneak, and whether a screen is open.')
  return lines.join('\n')
}

const keyRefusal = refusal({
  busy: 'A task of yours is running: keys are pressed while you have no task. Wait for it to end (or cancel_task), then press it.',
  unknown_method: 'The body on the game server is older than mod keys: it cannot press them.',
  bad_request: (why) => `Not pressed: ${why}.${/\bquest\.submit\b/.test(why) ? ' quest_book is the tool that presses those buttons.' : ''} press_key without "key" lists the keys.`,
})

export const pressKey: Tool = {
  name: 'press_key',
  description:
    'Press a key a mod adds, once, as a player does (to open what you wear on your back, to switch it on or off). Without "key": lists the keys. Shows what changed: a screen that opened, the data of what you wear, what the game said. Only while no task runs. Details: wear manual.',
  inputSchema: obj({
    key: str('As listed, e.g. keys.adventureBackpack.toggleActions.', { maxLength: 200 }),
    sneak: bool('Hold Shift with it.'),
  }),
  async run(ctx: ToolContext, i: { key?: string; sneak?: boolean }) {
    if (i.key === undefined || i.key.trim().length === 0) return keyList(ctx)
    const sneak = i.sneak === true
    return answered(async () => {
      const r = await ctx.bridge.botKey(ctx.botName, i.key!.trim(), sneak)
      if (r.screen) rememberSeenScreen(ctx, r.screen)
      return { content: formatKeyPress(r, sneak), data: r, keepWhole: true }
    }, keyRefusal)
  },
}

/** The longest a hold task holds keys at a time (the body's limit is 1200 ticks). */
export const HOLD_MAX_SECONDS = 60

export const holdKeys: Tool = {
  name: 'hold_keys',
  description:
    'Hold movement keys for a while (task): jump, sneak, forward toward a point. No path finding: you go straight ahead. Ends after "seconds", at height "y", "above" the ground, or within "range" of "toward". Flying (a pack, or "fly"): jump climbs, sneak sinks. Details: wear manual.',
  inputSchema: obj({
    seconds: must(num(`Up to ${HOLD_MAX_SECONDS}.`, { min: 0.05, max: HOLD_MAX_SECONDS })),
    jump: bool(),
    sneak: bool(),
    sprint: bool(),
    jumpAtEdge: bool('Jump where the floor ends.'),
    fly: bool('Tap jump twice first: start (true) or end creative-style flight.'),
    toward: obj({ x: must(num()), z: must(num()) }, 'Hold forward toward this column, or point (decimals).'),
    range: num('Let go this close to "toward" (default 1).', { min: 0.05, max: 32 }),
    y: num('Let go at this feet height.', { min: -64, max: 512 }),
    above: num('Let go at this height above the ground (0: touching down).', { min: 0, max: 256 }),
    queue,
  }),
  run: (ctx, i: { seconds: number; jump?: boolean; sneak?: boolean; sprint?: boolean; jumpAtEdge?: boolean; fly?: boolean; toward?: { x: number; z: number }; range?: number; y?: number; above?: number; queue?: boolean }) =>
    startTask(
      ctx,
      {
        type: 'hold',
        ticks: Math.max(1, Math.round(i.seconds * 20)),
        ...(i.jump === true ? { jump: true } : {}),
        ...(i.sneak === true ? { sneak: true } : {}),
        ...(i.sprint === true ? { sprint: true } : {}),
        ...(i.jumpAtEdge === true ? { jumpAtEdge: true } : {}),
        ...(typeof i.fly === 'boolean' ? { fly: i.fly } : {}),
        toward: i.toward,
        range: i.range,
        y: i.y,
        above: i.above,
      },
      i.queue,
    ),
}
