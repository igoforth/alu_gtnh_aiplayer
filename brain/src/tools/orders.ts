// Ordering from a network that delivers or makes things on request: an ME terminal, a Logistics Pipes request pipe
// or table. Two reads (what it offers, what it is working on) and one task (order_items). The body does the ordering
// the way a player does, at the block; see docs/PROTOCOL.md, "Ordering from a network".

import type { OrderOffers, OrderStatus } from '../bridge/protocol.ts'
import { arrivalText, formatPos, orderThing as thing } from './format.ts'
import { fluidAsked, itemFilter, thingAsked, writtenId } from './query.ts'
import { unlessRefused } from './refusals.ts'
import { bool, int, must, obj, str } from './schema.ts'
import { NO_DIG_ON_THE_WAY, USE_SIDES, failIfBusy, queue, startTask, turnOption } from './tasks.ts'
import { fail } from './types.ts'
import type { Tool, ToolResult } from './types.ts'

const deskAt = obj(
  { x: must(int()), y: must(int()), z: must(int()), side: str(undefined, { enum: USE_SIDES }) },
  'The ME terminal ("side": its face, when the block carries several) or Logistics Pipes request pipe or table.',
)

type DeskAt = { x: number; y: number; z: number; side?: string }

const OFFERS_PER_PAGE = 40
/** The most the body gives in one answer. */
const OFFERS_MAX_LIMIT = 100

const TOO_OLD = "The game server's mod is too old to read or place orders."

const KINDS: Record<string, string> = {
  me_terminal: 'ME terminal',
  logistics_request_pipe: 'Logistics Pipes request pipe',
  logistics_request_table: 'Logistics Pipes request table',
}

const kindName = (kind: string): string => KINDS[kind] ?? kind

export const listOffers: Tool = {
  name: 'list_offers',
  description:
    'What a network that takes orders has and can make, read at its ME terminal or Logistics Pipes request pipe or table: a page at a time, what it can make first.',
  inputSchema: obj({
    at: must(deskAt),
    query: str('Only entries whose name or id contains this.', { maxLength: 60 }),
    page: int('Page, from 1.', { min: 1 }),
    limit: int(`Entries per page (default ${OFFERS_PER_PAGE}).`, { min: 1, max: OFFERS_MAX_LIMIT }),
  }),
  async run(ctx, input: { at: DeskAt; query?: string; page?: number; limit?: number }): Promise<ToolResult> {
    const limit = input.limit ?? OFFERS_PER_PAGE
    const offset = ((input.page ?? 1) - 1) * limit
    const match = input.query?.trim()
    const offers = await unlessRefused(
      () => ctx.bridge.orderOffers({ bot: ctx.botName, ...input.at, ...(match ? { match } : {}), offset, limit }),
      (e) => e.code === 'unknown_method',
    )
    if (!offers) return fail(TOO_OLD)
    return { content: offersText(offers, input.at, offset), data: offers }
  },
}

function offersText(o: OrderOffers, at: DeskAt, offset: number): string {
  const head = `${kindName(o.kind)} at ${formatPos(at)}: ${o.total} kind(s)${offset > 0 || o.more ? `, showing ${offset + 1}–${offset + o.offers.length}` : ''}. What is ordered arrives ${arrivalText(o.arrives)}.`
  const lines = o.offers.map((f) => `${thing(f)}${f.craftable ? (f.count > 0 ? ' (can make more)' : ' (none now; can make it)') : ''}`)
  return [head, ...lines, ...(o.more ? [`… ${o.more} more: the next page, or "query".`] : [])].join('\n')
}

export const listOrders: Tool = {
  name: 'list_orders',
  description:
    'What a network is working on: each ME crafting CPU, what it is making and how much is left. Logistics Pipes shows none of its orders.',
  inputSchema: obj({ at: must(deskAt) }),
  async run(ctx, input: { at: DeskAt }): Promise<ToolResult> {
    const status = await unlessRefused(() => ctx.bridge.orderStatus({ bot: ctx.botName, ...input.at }), (e) => e.code === 'unknown_method')
    if (!status) return fail(TOO_OLD)
    return { content: statusText(status, input.at), data: status }
  },
}

function statusText(s: OrderStatus, at: DeskAt): string {
  const head = `${kindName(s.kind)} at ${formatPos(at)}`
  if (!s.tracked) return `${head}: ${s.note ?? 'this kind of network shows nothing of its orders'}. What was ordered arrives ${arrivalText(s.arrives)}.`
  const cpus = s.cpus ?? []
  if (cpus.length === 0) return `${head}: the network has no crafting CPU, so it can make nothing on order.`
  const lines = cpus.map((c) => {
    const name = c.name || '(unnamed)'
    if (!c.busy) return `${name}: idle, ${c.storage} bytes`
    const making = c.making ? thing(c.making) : 'something'
    return `${name}: making ${making}, ${c.remaining ?? '?'} of ${c.of ?? '?'} items left${c.suspended ? ', SUSPENDED' : ''}${c.by ? `, ordered by ${c.by}` : ''}`
  })
  return [`${head}: ${cpus.length} crafting CPU(s)`, ...lines].join('\n')
}

export const orderItems: Tool = {
  name: 'order_items',
  description:
    'Order one thing from a network that makes or delivers on request (task): at its ME terminal or Logistics Pipes request pipe or table, it gets the quote and starts the order. Lacking ingredients start nothing and are listed. It ends once the order is started; the result says where the goods arrive. Details: containers manual.',
  inputSchema: obj({
    at: must(deskAt),
    query: must(str('What to order: an item id ("mod:name/meta"), a name, or on an ME network a fluid by its name or internal name (count is then mB).', { maxLength: 160 })),
    count: must(int('How many.', { min: 1 })),
    quoteOnly: bool('true: stop after the quote; nothing is started.'),
    choices: obj({ cpu: str('ME: the crafting CPU to use. Default: the network picks.', { maxLength: 60 }) }),
    failIfBusy,
    queue,
  }),
  async run(ctx, i: { at: DeskAt; query: string; count: number; quoteOnly?: boolean; choices?: { cpu?: string }; failIfBusy?: boolean; queue?: boolean }) {
    const cpu = i.choices?.cpu?.trim()
    // An id is exact, as for every tool that acts; a name has to be one thing's name
    let what: { item: { id: string; meta?: number } } | { fluid: string }
    if (writtenId(i.query ?? '')) {
      const item = itemFilter(ctx.packdata?.items, i.query, '"query"')
      if ('error' in item) return fail(item.error)
      // NEI's picture of a fluid is not a thing a network holds: the fluid is what is ordered
      const pictured = item.meta !== undefined ? (ctx.packdata?.fluids?.ofDisplayItem(item.id, item.meta) ?? []) : []
      what = pictured.length === 1 ? { fluid: pictured[0]!.fluid } : { item }
    } else if (!ctx.packdata?.recipes) {
      // No local tables: what is not an id is a fluid by its internal name, as the body knows it
      const fluid = fluidAsked(ctx.packdata, i.query ?? '')
      if (typeof fluid !== 'string') return fluid
      what = { fluid }
    } else {
      const asked = thingAsked(ctx.packdata, i.query ?? '')
      if ('content' in asked) return asked
      what = asked.kind === 'fluid' ? { fluid: asked.fluid.fluid } : { item: { id: asked.id, meta: asked.meta } }
    }
    return startTask(
      ctx,
      { type: 'order', at: i.at, ...what, count: i.count, ...(i.quoteOnly === true ? { quoteOnly: true } : {}), ...(cpu ? { choices: { cpu } } : {}), ...NO_DIG_ON_THE_WAY, ...turnOption(i) },
      i.queue,
    )
  },
}

export const cancelOrder: Tool = {
  name: 'cancel_order',
  description:
    'Stop the job on one ME crafting CPU (task); list_orders names the CPUs. What it had made stays in the network.',
  inputSchema: obj({
    at: must(deskAt),
    cpu: must(str('Its name.', { maxLength: 60 })),
    failIfBusy,
    queue,
  }),
  async run(ctx, i: { at: DeskAt; cpu: string; failIfBusy?: boolean; queue?: boolean }) {
    return startTask(ctx, { type: 'cancel_order', at: i.at, cpu: i.cpu.trim(), ...NO_DIG_ON_THE_WAY, ...turnOption(i) }, i.queue)
  },
}
