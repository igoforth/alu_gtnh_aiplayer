import { _ } from '../i18n/agent.ts'
import { BridgeError } from '../bridge/protocol.ts'
import { dimName, formatPos } from './format.ts'
import { int, obj, str } from './schema.ts'
import { fail } from './types.ts'
import type { Tool } from './types.ts'

const NAME_MAX = 64
const NOTE_MAX = 200

/** A waypoint a player or a bot shared, or a place one pointed out, as the body tells it. */
export interface SharedWaypoint {
  kind: 'share' | 'mark'
  name: string
  x: number
  y: number
  z: number
  dim: number
  /** Every dimension the waypoint shows in, when there are several. */
  dims?: number[]
  note?: string
}

/**
 * A shared waypoint as a line of chat, in brackets because nobody typed it: it stands where the speaker's words would,
 * in what the model reads, the chat log and the panel.
 */
export function waypointText(w: SharedWaypoint): string {
  const place = { pos: formatPos(w), dim: dimName(w.dim) }
  const parts = [
    w.kind === 'mark'
      ? _('pointed out a place with a beacon: {{pos}} in {{dim}}', place)
      : _('shared a map waypoint: "{{name}}" at {{pos}} in {{dim}}', { name: w.name, ...place }),
    ...(w.dims !== undefined && w.dims.length > 1 ? [_('it shows in dimensions {{dims}}', { dims: w.dims.join(', ') })] : []),
    ...(w.note !== undefined && w.note.length > 0 ? [_('note: {{note}}', { note: w.note })] : []),
  ]
  return `[${parts.join(_('; '))}]`
}

/**
 * The talk line shares a place as a waypoint: the players get it in chat with a button that saves it to their map.
 * It goes through the Share Where I am mod, as a player's Share button does; whether the server has it is the body's
 * to say.
 */
export const shareWaypoint: Tool = {
  name: 'share_waypoint',
  description:
    'Share a place with everyone as a map waypoint: players see its name and coordinates in public chat with a [Save] button that puts it on their JourneyMap. The chat line already shows the coordinates, so what you say needs only the name. Give dimension when the place is in a different dimension from yours. Waypoints players share reach you as chat lines in brackets.',
  inputSchema: obj(
    {
      name: str('Name on the map.', { maxLength: NAME_MAX }),
      x: int(),
      y: int(undefined, { min: 0, max: 255 }),
      z: int(),
      dimension: int('Dimension id (0 overworld, -1 nether). Default: where you are.'),
      note: str('One short line shown under it in chat; it can be your whole message.', { maxLength: NOTE_MAX }),
    },
    ['name', 'x', 'y', 'z'],
  ),
  async run(ctx, input: { name: string; x: number; y: number; z: number; dimension?: number; note?: string }) {
    try {
      const sent = await ctx.bridge.waypointShare(ctx.botName, {
        name: input.name,
        x: input.x,
        y: input.y,
        z: input.z,
        ...(input.dimension !== undefined ? { dim: input.dimension } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
      })
      ctx.hooks.spoke?.({ kind: 'say', text: waypointText({ kind: 'share', ...sent }) })
      return `Shared "${sent.name}" at ${formatPos(sent)} in ${dimName(sent.dim)} with everyone online: players who have JourneyMap see it in chat with a [Save] button. Nothing shows whether anyone saved it.`
    } catch (e) {
      if (!(e instanceof BridgeError)) throw e
      if (e.code === 'unknown_method') return fail('The body on the game server is older than waypoint sharing: say the coordinates in chat instead.')
      if (e.code === 'not_found' && /Share Where I am/i.test(e.message)) return fail('This server has no Share Where I am mod, so waypoints cannot be shared: say the coordinates in chat instead.')
      throw e
    }
  },
}
