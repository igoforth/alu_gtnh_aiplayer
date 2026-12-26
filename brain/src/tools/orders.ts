// Ordering from a network that delivers or makes things on request: an ME terminal, a Logistics Pipes request pipe
// or table. Two reads (what it offers, what it is working on) and one task (order_items). The body does the ordering
// the way a player does, at the block; see docs/PROTOCOL.md, "Ordering from a network".

import type { OrderOffers, OrderStatus } from '../bridge/protocol.ts'
import { arrivalText, formatPos, orderThing as thing } from './format.ts'
import { unlessRefused } from './refusals.ts'
import { bool, int, must, obj, str } from './schema.ts'
import { NO_DIG_ON_THE_WAY, USE_SIDES, queue, startTask } from './tasks.ts'
import { fail } from './types.ts'
import type { Tool, ToolResult } from './types.ts'

const deskAt = obj(
  { x: must(int()), y: must(int()), z: must(int()), side: str(undefined, { enum: USE_SIDES }) },
  'Where orders are taken: an ME terminal (with "side", the face it is on, when the block carries several) or a Logistics Pipes request pipe or table.',
)

type DeskAt = { x: number; y: number; z: number; side?: string }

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
    'What a network offers at the place it takes orders (an ME terminal, a Logistics Pipes request pipe or table): what it has and what it can make, 40 a page, what it can make first. Reads from afar; nothing is opened.',
  inputSchema: obj({
    at: must(deskAt),
    match: str('Only items whose name or id contains this.', { maxLength: 60 }),
    page: int('Page, from 1.', { min: 1 }),
  }),
  async run(ctx, input: { at: DeskAt; match?: string; page?: number }): Promise<ToolResult> {
    const limit = 40
    const offset = ((input.page ?? 1) - 1) * limit
    const match = input.match?.trim()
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
  const lines = o.offers.map((f) => `${thing({ ...f, count: f.count })}${f.craftable ? (f.count > 0 ? ' (can make more)' : ' (none now; can make it)') : ''}`)
  return [head, ...lines, ...(o.more ? [`… ${o.more} more: the next page, or "match".`] : [])].join('\n')
}

export const listOrders: Tool = {
  name: 'list_orders',
  description:
    'What a network is working on, read at the place it takes orders. An ME network: each crafting CPU, what it is making and how much is left. A Logistics Pipes network shows nothing of its orders, and says so.',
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
    'Order one thing from a network that makes or delivers on request (task): walks to the ME terminal or Logistics Pipes request pipe or table, asks the network what the order would use and lack, and starts it. When the network lacks something nothing is started and the result lists it. It ends once the order is started: the result says where the goods arrive. Details: containers manual.',
  inputSchema: obj({
    at: must(deskAt),
    item: must(obj({ id: must(str()), meta: int(undefined, { min: 0 }) }, 'What to order.')),
    count: must(int('How many.', { min: 1 })),
    quoteOnly: bool('true: stop after the quote; nothing is started.'),
    choices: obj({ cpu: str('ME network: the name of the crafting CPU to use. Default: the network picks.', { maxLength: 60 }) }, 'Choices the network gives.'),
    queue,
  }),
  async run(ctx, i: { at: DeskAt; item: { id: string; meta?: number }; count: number; quoteOnly?: boolean; choices?: { cpu?: string }; queue?: boolean }) {
    const cpu = i.choices?.cpu?.trim()
    return startTask(
      ctx,
      { type: 'order', at: i.at, item: i.item, count: i.count, ...(i.quoteOnly === true ? { quoteOnly: true } : {}), ...(cpu ? { choices: { cpu } } : {}), ...NO_DIG_ON_THE_WAY },
      i.queue,
    )
  },
}
