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
  'The ME terminal ("side": its face, when the block carries several) or Logistics Pipes request pipe or table.',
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
    'What a network that takes orders has and can make, read at its ME terminal or Logistics Pipes request pipe or table: 40 a page, what it can make first.',
  inputSchema: obj({
    at: must(deskAt),
    match: str('Name or id contains this.', { maxLength: 60 }),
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
  const lines = o.offers.map((f) => `${thing(f)}${f.craftable ? (f.count > 0 ? ' (can make more)' : ' (none now; can make it)') : ''}`)
  return [head, ...lines, ...(o.more ? [`… ${o.more} more: the next page, or "match".`] : [])].join('\n')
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
    item: obj({ id: must(str()), meta: int(undefined, { min: 0 }) }, 'The item to order.'),
    fluid: str('Instead of "item", on an ME network: a fluid by its name in list_offers; count is then mB.', { maxLength: 80 }),
    count: must(int('How many.', { min: 1 })),
    quoteOnly: bool('true: stop after the quote; nothing is started.'),
    choices: obj({ cpu: str('ME: the crafting CPU to use. Default: the network picks.', { maxLength: 60 }) }),
    queue,
  }),
  async run(ctx, i: { at: DeskAt; item?: { id: string; meta?: number }; fluid?: string; count: number; quoteOnly?: boolean; choices?: { cpu?: string }; queue?: boolean }) {
    const cpu = i.choices?.cpu?.trim()
    const fluid = i.fluid?.trim()
    if ((i.item === undefined) === !fluid) return fail('Give "item" or "fluid", one of the two.')
    return startTask(
      ctx,
      { type: 'order', at: i.at, ...(fluid ? { fluid } : { item: i.item }), count: i.count, ...(i.quoteOnly === true ? { quoteOnly: true } : {}), ...(cpu ? { choices: { cpu } } : {}), ...NO_DIG_ON_THE_WAY },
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
    queue,
  }),
  async run(ctx, i: { at: DeskAt; cpu: string; queue?: boolean }) {
    return startTask(ctx, { type: 'cancel_order', at: i.at, cpu: i.cpu.trim(), ...NO_DIG_ON_THE_WAY }, i.queue)
  },
}
