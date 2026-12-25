// The center shared by the tools that "look around" (look_around, find_blocks, list_containers, list_stock,
// find_in_containers, find_machines):
// itself by default; with at, that place. When the owner is talking about something at a certain place (their chests,
// a drawer controller, some machine),
// that place should be the center and not itself: standing fifty blocks away, it would see nothing around itself.

import type { Center } from '../bridge/protocol.ts'
import { formatPos } from './format.ts'
import { obj } from './schema.ts'
import type { ToolContext } from './types.ts'

export interface At {
  x: number
  y: number
  z: number
}

// Several tools have it and it is sent to the model every turn: keep the description as short as possible, without
// descriptions for x, y and z.
// When nothing was found around itself, the result has a separate reminder (ELSEWHERE_HINT), so nothing more is
// needed here.
export const AT = obj(
  { x: { type: 'integer' }, y: { type: 'integer', minimum: 0, maximum: 255 }, z: { type: 'integer' } },
  ['x', 'y', 'z'],
  'Look around this place instead of yourself: where your owner stands, a chest or machine they mean.',
)

export interface LookFrom {
  center: Center
  /** The end of "within N blocks of …" in the result: you, or that place's coordinates. */
  of: string
  /** The reminder added when nothing was found around itself; not used when at was given. */
  hint: string
}

export const ELSEWHERE_HINT = ' If it is at some other place (where your owner is, or a position they named), look around that place: give "at".'

/** Around at when given (in the dimension it is in itself), otherwise around itself. */
export async function lookFrom(ctx: ToolContext, at: At | undefined): Promise<LookFrom> {
  if (!at) return { center: { bot: ctx.botName }, of: 'you', hint: ELSEWHERE_HINT }
  // The coordinates themselves have no dimension: unsaid, the body takes it as the overworld, so include the
  // dimension it is in now
  const status = await ctx.bridge.botStatus(ctx.botName)
  return { center: { x: at.x, y: at.y, z: at.z, ...(status.dim !== undefined ? { dim: status.dim } : {}) }, of: formatPos(at), hint: '' }
}
