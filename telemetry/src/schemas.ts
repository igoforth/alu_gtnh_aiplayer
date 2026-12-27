// What a record must look like to be kept (docs/TELEMETRY.md). Everything a brain sends comes from a machine we do
// not run, and what is kept is read later by people and by models: so every object is strict (a field that is not
// named here refuses the record), every string and list has a length, and a kind that is not listed is not taken.
// The bounds follow what the brain itself writes (brain/src/telemetry/sources.ts, store/feedback.ts), with room for
// the note it leaves where it cut a text.

import { z } from 'zod'

export const RECORD_SCHEMA = 1

/** Records dated before this are not ours; it also bounds which month partitions a client can make appear. */
const EARLIEST = Date.UTC(2024, 0, 1)
const CLOCK_SLACK_MS = 24 * 60 * 60 * 1000

const count = z.number().int().min(0).max(1_000_000_000)
const millis = z.number().min(0).max(1_000_000_000_000)
/** A moment in milliseconds. Whether it is plausible as "now" is checked on the envelope, which knows the time. */
const moment = z.number().int().min(EARLIEST).max(Date.UTC(2100, 0, 1))
const short = z.string().min(1).max(64)
const toolName = z.string().regex(/^[A-Za-z0-9_.:-]{1,80}$/)
const text = (max: number) => z.string().max(max)

const feedback = z.discriminatedUnion('t', [
  z.strictObject({
    t: z.literal('report'),
    id: z.string().regex(/^f\d{1,9}$/),
    report: z.strictObject({
      title: text(200),
      category: z.enum(['missing_tool', 'tool_problem', 'data_or_manual', 'cannot_do', 'other']),
      goal: text(700),
      problem: text(1100),
      wish: text(700).optional(),
      time: moment,
      context: z.strictObject({
        bot: short,
        brainVersion: short,
        modVersion: short.optional(),
        turn: count.optional(),
        instruction: text(1600),
        recentTools: z.array(z.strictObject({ tool: toolName, input: text(400), result: text(600), isError: z.literal(true).optional() })).max(6),
        tasks: z.array(z.strictObject({ id: short, type: short.optional(), state: short.optional(), error: short.optional() })).max(10),
      }),
    }),
  }),
  z.strictObject({ t: z.literal('again'), id: z.string().regex(/^f\d{1,9}$/), time: moment }),
  z.strictObject({ t: z.literal('status'), id: z.string().regex(/^f\d{1,9}$/), time: moment, status: z.enum(['new', 'seen', 'handled']) }),
])

const toolTotals = z.strictObject({ calls: count, errors: count, ms: millis })

const program = z.strictObject({
  run: z.string().regex(/^[a-z]\d{1,9}$/),
  type: z.enum(['program', 'routine']),
  name: text(200),
  code: text(20_000),
  status: z.enum(['done', 'failed', 'stopped', 'limit', 'cut_off']),
  ending: text(4000).optional(),
  endedAt: moment.optional(),
  tasks: count.optional(),
  errors: count.optional(),
  waits: count.optional(),
  waitedMs: millis.optional(),
  value: text(4100).optional(),
  calls: count,
  tools: z.record(toolName, toolTotals).refine((tools) => Object.keys(tools).length <= 400, 'more than 400 tools'),
  steps: z.array(z.strictObject({ tool: toolName, ok: z.boolean(), ms: millis, task: short.optional() })).max(400),
  failures: z.array(z.strictObject({ n: count, tool: toolName, input: text(2100), text: text(2100) })).max(20),
  logs: z.array(text(600)).max(40),
})

/** Every kind the collector takes, with what its body must be. */
export const BODIES = { feedback, program } as const
export type Kind = keyof typeof BODIES

const envelopeOf = <K extends Kind>(kind: K) =>
  z.strictObject({
    schema: z.literal(RECORD_SCHEMA),
    id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
    kind: z.literal(kind),
    time: moment,
    bot: text(64),
    version: z.strictObject({ brain: short, mod: short.optional() }),
    body: BODIES[kind],
  })

export const record = z.discriminatedUnion('kind', [envelopeOf('feedback'), envelopeOf('program')])
export type ValidRecord = z.infer<typeof record>

/** Why a record was refused, without anything of what it held: where in it, and what was wrong there. */
export function reasonOf(error: z.ZodError): string {
  const issue = error.issues[0]!
  const where = issue.path.map((p) => (typeof p === 'number' ? `[${p}]` : String(p))).join('.').replaceAll('.[', '[')
  const what = issue.code === 'invalid_union' && where === '' ? 'kind is not one the collector takes' : issue.message
  return where === '' ? what : `${where}: ${what}`
}

/** A time the sender's clock could not have had yet. */
export const fromTheFuture = (time: number, now: number): boolean => time > now + CLOCK_SLACK_MS
