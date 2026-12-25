// read_log: looks through its own activity log (the one on the panel's "Chat" page, logs/activity-*.jsonl).
// Read-only, a library function, available to both lines.
// History compaction replaces earlier turns with a handoff note, and the original text is no longer in the
// conversation history; what the owner once said and what was found back then can be looked up here.

import { cutDetail } from '../store/activity-log.ts'
import { DETAIL_MAX, LOG_KEEP_DAYS } from '../store/activity-log.ts'
import type { ActivityEntry, ActivityKind, LogQuery } from '../store/activity-log.ts'
import { arr, int, num, obj, str } from './schema.ts'
import { clockText, momentOf, wallTime } from '../time-zone.ts'
import { DEFAULT_RESULT_MAX_CHARS, fail } from './types.ts'
import type { Tool, ToolResult } from './types.ts'

const LOG_LIMIT_DEFAULT = 30
const LOG_LIMIT_MAX = 200
/** How many characters of each entry's text and details are given on a page; to see it all, use id. */
const TEXT_SHOWN = 400
const DETAIL_SHOWN = 300

/** The categories the model names → kinds in the log. */
const KIND_GROUPS: Record<string, readonly ActivityKind[]> = {
  said: ['say'],
  heard: ['chat', 'whisper', 'command'],
  tools: ['tool_call', 'tool_result'],
  relay: ['relay'],
  // What the two lines write: the work line's, and the talk line's (shown only to the owner on the panel)
  thought: ['model_text', 'reply'],
  turns: ['turn'],
  events: ['event'],
  notes: ['info', 'error'],
  runs: ['run'],
  calls: ['model_call'],
}
/** When no categories are named: everything except the accounts of model calls. */
const DEFAULT_KINDS: readonly ActivityKind[] = Object.entries(KIND_GROUPS).flatMap(([group, kinds]) => (group === 'calls' ? [] : kinds))

const pad = (n: number): string => String(n).padStart(2, '0')

/** Writes a time in the log as month-day hour:minute:second, on the clock the model reads (time-zone.ts). */
export function logStamp(time: number): string {
  const d = wallTime(time)
  return `${pad(d.month)}-${pad(d.day)} ${clockText(time, true)}`
}

/**
 * Reads a time the model wrote as a timestamp (on the clock it reads): "2026-11-11 14:30", "11-11 14:30", "14:30" (today),
 * "2026-11-11"; seconds are allowed.
 * end: with only a date, take the last moment of that day; with only minutes, the last second of that minute. Returns
 * undefined when it can't be understood.
 */
export function parseLogTime(text: string, now: number, end: boolean): number | undefined {
  const m = /^(?:(?:(\d{4})-)?(\d{1,2})-(\d{1,2}))?(?:[ T]?(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(text.trim())
  if (!m || (m[2] === undefined && m[4] === undefined)) return undefined
  const today = wallTime(now)
  const year = m[1] !== undefined ? Number(m[1]) : today.year
  const month = m[2] !== undefined ? Number(m[2]) : today.month
  const day = m[3] !== undefined ? Number(m[3]) : today.day
  const hasClock = m[4] !== undefined
  const hour = hasClock ? Number(m[4]) : end ? 23 : 0
  const minute = hasClock ? Number(m[5]) : end ? 59 : 0
  const second = m[6] !== undefined ? Number(m[6]) : end ? 59 : 0
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return undefined
  const at = momentOf({ year, month, day, hour, minute, second, ms: end ? 999 : 0 })
  return Number.isNaN(at) ? undefined : at
}

/**
 * The details and their original length: those over the limit were cut when the log was written, with the original
 * length kept at the end.
 */
function detailOf(e: ActivityEntry): { text: string; original?: number } | undefined {
  if (e.detail === undefined || e.detail.length === 0) return undefined
  // The truncation note is written in the bot's language of the day; cutDetail reads it in any language.
  return cutDetail(e.detail)
}

function headOf(e: ActivityEntry): string {
  const where = `${e.agent !== undefined ? ` ${e.agent}` : ''}${e.helper !== undefined ? ` ${e.helper}` : ''}${e.turn !== undefined ? ` turn ${e.turn}` : ''}${e.step !== undefined ? ` step ${e.step}` : ''}`
  // Whom a whisper went to is kept separately in to (text has only the words)
  const to = e.kind === 'say' && e.channel === 'whisper' ? ` (whisper to ${e.to ?? '?'})` : ''
  return `#${e.id} [${logStamp(e.time)}]${where} · ${e.kind}${e.who !== undefined ? ` ${e.who}` : ''}${to}${e.isError ? ' (error)' : ''}:`
}

/** An entry on a page: a line of text, and for those with details, their beginning. */
function entryLines(e: ActivityEntry): string {
  const text = e.text.length > TEXT_SHOWN ? `${e.text.slice(0, TEXT_SHOWN)}… (${e.text.length} chars; id: ${e.id} shows it whole)` : e.text
  const detail = detailOf(e)
  if (!detail) return `${headOf(e)} ${text}`
  const size = `${detail.text.length} chars${detail.original !== undefined ? `, the log kept that much of ${detail.original}` : ''}`
  const body = detail.text.length > DETAIL_SHOWN ? `${detail.text.slice(0, DETAIL_SHOWN)}…` : detail.text
  return `${headOf(e)} ${text}\n    detail (${size}${detail.text.length > DETAIL_SHOWN ? `; id: ${e.id} shows it whole` : ''}): ${body.replace(/\n/g, '\n    ')}`
}

/**
 * Looks through the activity log. A library function: it takes no room in the list and is called from programs; the
 * model calling this name directly runs it too.
 * With a starting point (turn, from, after) it reads forward from there, otherwise it gives the latest ones; when a
 * page isn't enough, it says how many there are before and after and how to read on.
 */
export const readLog: Tool = {
  name: 'read_log',
  description:
    `Your activity log, read-only: every turn's opening message, what players said and what you said, each tool call and its result, your text, what passed between the talk line and the worker, events, errors. It is what the control panel shows, kept for the last ${LOG_KEEP_DAYS} days that have entries, so it still holds the turns that were replaced by a handover record in your history. ` +
    'Conditions combine. With a starting point (turn, from, after) you read forward from it; otherwise you get the latest entries that match. A page lists each entry on a line with the start of its detail; id reads one entry whole.',
  brief: '{turn?, turnTo?, from?, to?, query?, kinds?, id?, after?, before?}: your activity log, which still holds turns that left your history -> entries[{id, time, kind, turn, who, text, detail}]',
  inputSchema: obj({
    turn: int('Entries of this turn (the handover record at the top of your history says which turns it replaced).', { min: 1 }),
    turnTo: int('With turn: through this turn.', { min: 1 }),
    from: str('Not before this local time: "2026-11-11 14:30", "11-11 14:30", "14:30" (today), or a date.'),
    to: str('Not after this local time, written the same way.'),
    minutes: num('Only the last so many minutes.', { min: 0.1, max: 100_000 }),
    query: str('Words that must all appear (in the text, the detail or the name; case does not matter).', { maxLength: 200 }),
    kinds: arr(
      'Only these: said (what you said in chat), heard (players, whispers, the owner on the control panel), tools (calls and results), relay (between the talk line and the worker), thought (your text that was not said), turns (each turn\'s opening message), events, notes (info and errors), runs (programs), calls (model-call accounting; left out unless asked).',
      str(undefined, { enum: Object.keys(KIND_GROUPS) }),
      { max: 10 },
    ),
    line: str('Only the entries of one line: talk or work (plus what belongs to no line: the system, older entries). Default: both lines; each entry says whose it is.', { enum: ['talk', 'work'] }),
    helper: str('Only the entries of one helper the talk line sent off (like "h3"): its steps, tool calls and what it handed back.', { maxLength: 12 }),
    id: int('One entry whole, by its # number.', { min: 1 }),
    offset: int('With id: start this many characters into its detail (when the detail did not fit in one result).', { min: 0 }),
    after: int('Continue forward: entries after this # number.', { min: 0 }),
    before: int('Continue backward: the latest entries before this # number.', { min: 1 }),
    limit: int(`Entries per page (default ${LOG_LIMIT_DEFAULT}).`, { min: 1, max: LOG_LIMIT_MAX }),
  }),
  async run(ctx, i: { turn?: number; turnTo?: number; from?: string; to?: string; minutes?: number; query?: string; kinds?: string[]; line?: string; helper?: string; id?: number; offset?: number; after?: number; before?: number; limit?: number }): Promise<ToolResult> {
    if (!ctx.activityLog) return fail('This brain keeps no activity log that can be read.')
    const now = ctx.now()
    const cap = ctx.maxResultChars?.() ?? DEFAULT_RESULT_MAX_CHARS

    // One entry in full
    if (i.id !== undefined) {
      const page = ctx.activityLog.search({ id: i.id, limit: 1, from: 'earliest' })
      const e = page.entries[0]
      if (!e) return fail(`There is no entry #${i.id} in the log${page.oldestTime !== undefined ? ` (it goes back to ${logStamp(page.oldestTime)}; older days are deleted)` : ''}.`)
      const detail = detailOf(e)
      const data = { entry: e }
      if (!detail) return { content: `${headOf(e)} ${e.text}\n(This entry has no detail.)`, data }
      const offset = Math.min(i.offset ?? 0, detail.text.length)
      const room = Math.max(500, cap - e.text.length - 400)
      const piece = detail.text.slice(offset, offset + room)
      const left = detail.text.length - offset - piece.length
      const kept = detail.original !== undefined ? ` The log kept only the first ${detail.text.length} of the ${detail.original} chars this had (it cuts a detail at ${DETAIL_MAX}); the rest is not stored anywhere.` : ''
      const range = offset > 0 || left > 0 ? `, chars ${offset}–${offset + piece.length} of ${detail.text.length}` : ` (${detail.text.length} chars)`
      const more = left > 0 ? `\n${left} more chars of this detail: id: ${e.id}, offset: ${offset + piece.length}.` : ''
      return { content: `${headOf(e)} ${e.text}\ndetail${range}:\n${piece}${more}${kept ? `\n${kept.trim()}` : ''}`, data }
    }

    const query: LogQuery = { limit: i.limit ?? LOG_LIMIT_DEFAULT, from: i.before === undefined && (i.after !== undefined || i.turn !== undefined || i.from !== undefined || i.helper !== undefined) ? 'earliest' : 'latest' }
    const scope: string[] = []
    if (i.turn !== undefined) {
      const to = i.turnTo ?? i.turn
      if (to < i.turn) return fail(`turnTo (${to}) is before turn (${i.turn})`)
      query.turnFrom = i.turn
      query.turnTo = to
      scope.push(to === i.turn ? `turn ${i.turn}` : `turns ${i.turn}–${to}`)
    } else if (i.turnTo !== undefined) {
      query.turnTo = i.turnTo
      scope.push(`turns up to ${i.turnTo}`)
    }
    if (i.from !== undefined) {
      const at = parseLogTime(i.from, now, false)
      if (at === undefined) return fail(`from: "${i.from}" is not a time I can read. Write it like "2026-11-11 14:30", "11-11 14:30" or "14:30" (local time; now is ${logStamp(now)}).`)
      query.since = at
      scope.push(`from ${logStamp(at)}`)
    }
    if (i.to !== undefined) {
      const at = parseLogTime(i.to, now, true)
      if (at === undefined) return fail(`to: "${i.to}" is not a time I can read. Write it like "2026-11-11 14:30", "11-11 14:30" or "14:30" (local time; now is ${logStamp(now)}).`)
      query.until = at
      scope.push(`to ${logStamp(at)}`)
    }
    if (i.minutes !== undefined) {
      query.since = Math.max(query.since ?? 0, now - i.minutes * 60_000)
      scope.push(`the last ${i.minutes} minute(s)`)
    }
    const words = (i.query ?? '').split(/\s+/).filter((w) => w.length > 0)
    if (words.length > 0) {
      query.words = words
      scope.push(`containing ${words.map((w) => `"${w}"`).join(' and ')}`)
    }
    const groups = [...new Set(i.kinds ?? [])]
    query.kinds = groups.length > 0 ? groups.flatMap((g) => KIND_GROUPS[g] ?? []) : DEFAULT_KINDS
    if (groups.length > 0) scope.push(`kinds ${groups.join(', ')}`)
    if (i.line !== undefined) {
      query.agent = i.line
      scope.push(`only the ${i.line === 'talk' ? 'talk line' : 'worker'}'s entries and what belongs to no line`)
    }
    if (i.helper !== undefined) {
      query.helper = i.helper.trim()
      scope.push(`only helper ${query.helper}`)
    }
    if (i.after !== undefined) query.afterId = i.after
    if (i.before !== undefined) query.beforeId = i.before

    const page = ctx.activityLog.search(query)
    const what = scope.length > 0 ? scope.join(', ') : 'everything'
    const reach = page.oldestTime !== undefined ? `The log goes back to ${logStamp(page.oldestTime)}; now is ${logStamp(now)}.` : 'The log is empty.'
    if (page.entries.length === 0) {
      const none = page.matched > 0 ? `No more entries ${i.after !== undefined ? `after #${i.after}` : `before #${i.before}`}: ${page.matched} match in all` : 'No entries match'
      return { content: `${none} (asked for: ${what}). ${reach}`, data: { entries: [], matched: page.matched, earlier: page.earlier, later: page.later, shown: 0 } }
    }

    // A page's text stays within the limit of a single result: as many entries as fit, starting from the end this
    // page is read from
    const budget = Math.max(800, cap - 700)
    const texts = page.entries.map(entryLines)
    const forward = query.from === 'earliest'
    let used = 0
    let shown = 0
    for (const text of forward ? texts : [...texts].reverse()) {
      if (shown > 0 && used + text.length + 1 > budget) break
      used += text.length + 1
      shown++
    }
    const listed = forward ? page.entries.slice(0, shown) : page.entries.slice(page.entries.length - shown)
    const lines = forward ? texts.slice(0, shown) : texts.slice(texts.length - shown)
    const first = listed[0]!
    const last = listed[listed.length - 1]!
    const earlier = page.earlier + (forward ? 0 : page.entries.length - shown)
    const later = page.later + (forward ? page.entries.length - shown : 0)
    const head = `Activity log, ${what}: ${page.matched} entr${page.matched === 1 ? 'y matches' : 'ies match'}; here ${listed.length === 1 ? `is #${first.id}` : `are #${first.id}–#${last.id} (${listed.length})`}, oldest first.`
    const tail: string[] = []
    if (earlier > 0) tail.push(`${earlier} earlier one(s) match: the same input with before: ${first.id}.`)
    if (later > 0) tail.push(`${later} later one(s) match: the same input with after: ${last.id}.`)
    if (listed.some((e) => e.text.length > TEXT_SHOWN || (e.detail?.length ?? 0) > DETAIL_SHOWN)) tail.push('id: <number> reads one entry whole.')
    tail.push(reach)
    return { content: [head, ...lines, tail.join(' ')].join('\n'), data: { entries: page.entries, matched: page.matched, earlier: page.earlier, later: page.later, shown: listed.length } }
  },
}
