// The roster: which of a line's tools the model always has, and how it finds the rest.
//
// A line's list (index.ts) is split in two for the model. The loaded tools (LOADED) are sent with every request: the
// few that make up most calls, plus the ones a line needs to stop or report whatever else is going on. Everything else
// is deferred: the model sees only its name, under its group, in find_tools' description, and gets its description and
// parameters by searching. A found tool is called through use_tool {name, input}; where the model API loads tool
// definitions on demand itself (Anthropic's defer_loading), the adapter also sends the deferred definitions and turns
// the search result into references, and the found tool is called by its own name.
//
// The list sent to the model therefore never changes during a conversation, on any model API: a prompt cache that
// starts with the tool list keeps matching, and a session that holds the list (Claude Code) is never restarted for it.
// What was found stays in the conversation as the search's result, so it lasts exactly as long as that part of the
// history does; after a handoff note replaces it, the model searches again.
//
// Deferring changes what the model is shown, not what it may do: runTool finds every name of the line whether it was
// searched for or not.

import type { ToolSpec } from '../llm/index.ts'
import { must, obj, repair, str } from './schema.ts'
import type { ObjectSchema } from './schema.ts'
import type { ToolLine } from './types.ts'

export const FIND_TOOLS = 'find_tools'
export const USE_TOOL = 'use_tool'

/**
 * The tools each line always has. Chosen from three days of the live bots' calls (seven bots, 10,549 calls): the most
 * called first, until the large majority of a line's calls is covered, and then what it takes to stop or report
 * (stop_routine, cancel_task, report; stop_work, work_line_status) however seldom those are called.
 *   work    84% of its calls (run_program 25, start_routine 16, todo 5, report 5, routine_status 4, set_reminder 4,
 *           read_manual 3, go_to 3, withdraw_items 3, click_slot 3, task_status 3, deposit_items 2, open_screen 2, …)
 *   talk    81% directly (say 26, tell_work_line 20, whisper 18, todo 12, …) and 94% with ask, which took over the
 *           programs and lookups the talk line still ran itself when the calls were counted
 *   helper  95% (run_program 55, find_recipes 7, find_item 7, read_guide 6, inspect_block 6, read_manual 5, …)
 * base_methods is loaded on the work and talk lines though the count came from before it held the base's locations
 * and setups: "where is X" is asked before most trips and by players in chat (about 1,500 characters a turn on each
 * line). set_base_method stays deferred: at over 4,000 characters it would add half again to what the talk line is
 * sent, and recording a place is far rarer than looking one up; remember's description and both prompts name it.
 * A name a line does not have is ignored for it.
 */
export const LOADED: Record<ToolLine, readonly string[]> = {
  work: [
    'report',
    'run_program',
    'start_routine',
    'routine_status',
    'stop_routine',
    'task_status',
    'cancel_task',
    'todo',
    'remember',
    'base_methods',
    'set_reminder',
    'read_manual',
    'go_to',
    'inspect_block',
    'withdraw_items',
    'deposit_items',
    'open_screen',
    'click_slot',
    'use_control',
    'close_screen',
  ],
  talk: ['say', 'whisper', 'tell_work_line', 'work_line_status', 'stop_work', 'ask', 'inspect_entity', 'todo', 'remember', 'base_methods', 'set_reminder', 'find_item', 'read_manual'],
  helper: ['run_program', 'find_recipes', 'find_item', 'read_guide', 'inspect_block', 'read_manual', 'find_machines', 'list_containers', 'find_in_containers'],
}

/**
 * Every tool's group: one word that finds the whole group in a search, and the heading its name stands under in
 * find_tools' description. A tool is in exactly one (test/tool-roster.test.ts checks that none is left out).
 */
export const TOOL_GROUPS: Record<string, readonly string[]> = {
  travel: ['go_to', 'go_to_player', 'follow_player', 'go_home'],
  terrain: ['flatten_area', 'clear_area', 'fill_area', 'dig_blocks', 'place_blocks'],
  items: ['withdraw_items', 'deposit_items', 'collect_items', 'give_items', 'haul_items', 'use_item', 'attack', 'inspect_item'],
  crafting: ['craft_item', 'process_items', 'find_recipes', 'find_machines', 'total_materials', 'planner', 'order_items', 'cancel_order'],
  storage: ['find_item', 'find_in_containers', 'list_containers', 'list_stock', 'list_drawers', 'list_offers', 'list_orders'],
  screens: ['open_screen', 'click_slot', 'use_control', 'close_screen', 'press_key', 'hold_keys'],
  computers: ['computer_shell', 'computer_edit', 'computer_screen'],
  designs: ['list_designs', 'build_blueprint', 'check_blueprint', 'read_blueprint', 'view_image', 'view_draft', 'publish_draft', 'delete_draft'],
  world: ['get_status', 'look_around', 'scan_area', 'view_area', 'find_blocks', 'inspect_block', 'trace_network', 'probe_block', 'read_blocks', 'inspect_entity', 'list_entities', 'find_structure', 'check_structure'],
  quests: ['find_quests', 'get_quest', 'quest_book', 'list_quest_lines', 'read_guide'],
  tasks: ['task_status', 'cancel_task', 'run_command'],
  programs: ['run_program', 'start_routine', 'routine_status', 'stop_routine'],
  helpers: ['ask', 'start_helper', 'helper_status'],
  records: ['todo', 'remember', 'forget', 'set_reminder', 'watch', 'base_methods', 'set_base_method', 'list_manuals', 'read_manual', 'write_manual', 'report_problem'],
  chat: ['say', 'whisper', 'share_waypoint', 'recent_chat', 'read_log', 'report'],
  worker: ['tell_work_line', 'work_line_status', 'stop_work'],
  squad: ['summon', 'roster'],
}

const GROUP_OF = new Map<string, string>(Object.entries(TOOL_GROUPS).flatMap(([group, names]) => names.map((name) => [name, group] as const)))

/** The group a tool is in; one that was given none is found under "other". */
export function groupOf(name: string): string {
  return GROUP_OF.get(name) ?? 'other'
}

/** One thing a search can find: a deferred tool of the line, or a library function. */
export interface RosterEntry {
  name: string
  /** Its description, as the model would be sent it. */
  description: string
  /** Its parameters, as the model would be sent them. */
  inputSchema: object
  /** A library function: its line of the index (parameters, purpose, what is in data). */
  brief?: string
  /** How it is reached: by a call of the model's, or only from a program or a routine. */
  reach: 'call' | 'program' | 'routine'
}

const MATCHES_MAX = 3
const NAMED_MAX = 8
const QUERY_MAX_CHARS = 200

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    // "a", "to", "of" say nothing about a tool; a short word of a script without spaces does
    .filter((w) => w.length > 2 || (w.length > 0 && /[^\p{ASCII}]/u.test(w)))
}

/** A word without the endings that separate "items" from "item" and "digging" from "dig". */
function stem(word: string): string {
  if (word.length > 5 && word.endsWith('ing')) {
    const base = word.slice(0, -3)
    return base.at(-1) === base.at(-2) ? base.slice(0, -1) : base
  }
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1)
  return word
}

function schemaWords(schema: unknown, names: string[], described: string[]): void {
  if (typeof schema !== 'object' || schema === null) return
  const s = schema as { properties?: Record<string, unknown>; items?: unknown; description?: unknown }
  if (typeof s.description === 'string') described.push(s.description)
  for (const [key, sub] of Object.entries(s.properties ?? {})) {
    names.push(key)
    schemaWords(sub, names, described)
  }
  if (s.items !== undefined) schemaWords(s.items, names, described)
}

interface Indexed {
  entry: RosterEntry
  name: Set<string>
  group: string
  description: Set<string>
  args: Set<string>
  argText: Set<string>
  /** Everything, for a query in a script that has no spaces between words. */
  text: string
}

function indexOf(entry: RosterEntry): Indexed {
  const args: string[] = []
  const described: string[] = []
  schemaWords(entry.inputSchema, args, described)
  const set = (texts: string[]) => new Set(texts.flatMap(words).map(stem))
  return {
    entry,
    name: set([entry.name]),
    group: groupOf(entry.name),
    description: set([entry.description, entry.brief ?? '']),
    args: set(args),
    argText: set(described),
    text: [entry.name, entry.description, entry.brief ?? '', ...args, ...described].join('\n').toLowerCase(),
  }
}

/**
 * How well one entry answers the query's words. A word counts most in the name and the group, then in the
 * description, then in the parameters; a word found nowhere counts nothing, and an entry in which no word is found is
 * no match.
 */
function score(indexed: Indexed, query: readonly string[]): number {
  let total = 0
  for (const raw of query) {
    const word = stem(raw)
    if (indexed.name.has(word)) total += 10
    else if (indexed.group === raw || stem(indexed.group) === word) total += 8
    else if (indexed.description.has(word)) total += 4
    else if (indexed.args.has(word)) total += 3
    else if (indexed.argText.has(word)) total += 1
    // A word of a script written without spaces (Chinese) is matched as it stands
    else if (/[^\p{ASCII}]/u.test(raw) && indexed.text.includes(raw)) total += 3
  }
  return total
}

export interface RosterMatches {
  /** What the query was taken as: the names it listed, a group it named, or its words. */
  by: 'names' | 'group' | 'words'
  /** The matches shown whole, best first. */
  found: RosterEntry[]
  /** Further matches, by name only. */
  more: RosterEntry[]
  /** Names in the query that are already in the model's list. */
  loaded: string[]
  /** Highest word-match score when matched by words. */
  topScore?: number
}

/**
 * Searches the roster. A query that is nothing but tool names gives exactly those; one that is a group's name gives
 * the group; anything else is matched by its words against names, groups, descriptions, parameter names and parameter
 * descriptions.
 */
export function searchRoster(entries: readonly RosterEntry[], loaded: readonly string[], query: string): RosterMatches {
  const asked = words(query.slice(0, QUERY_MAX_CHARS).replaceAll('_', ' '))
  const named = query
    .toLowerCase()
    .split(/[\s,;]+/)
    .filter((w) => w.length > 0)
  const byName = new Map(entries.map((e) => [e.name, e] as const))
  const alreadyLoaded = named.filter((n) => loaded.includes(n))
  if (named.length > 0 && named.every((n) => byName.has(n) || loaded.includes(n))) {
    const found = [...new Set(named)].flatMap((n) => byName.get(n) ?? [])
    return { by: 'names', found: found.slice(0, NAMED_MAX), more: found.slice(NAMED_MAX), loaded: alreadyLoaded }
  }
  const group = named.length === 1 ? Object.keys(TOOL_GROUPS).find((g) => g === named[0] || stem(g) === stem(named[0]!)) : undefined
  if (group !== undefined) {
    const members = callable(entries.filter((e) => groupOf(e.name) === group))
    if (members.shown.length > 0) return { by: 'group', found: members.shown.slice(0, NAMED_MAX), more: [...members.shown.slice(NAMED_MAX), ...members.rest], loaded: TOOL_GROUPS[group]!.filter((n) => loaded.includes(n)) }
  }
  const ranked = entries
    .map((entry, order) => ({ entry, order, points: score(indexOf(entry), asked) }))
    .filter((r) => r.points > 0)
    .sort((a, b) => b.points - a.points || a.order - b.order)
  // Only what comes near the best match is shown whole: a word that also turns up in one parameter's description
  // somewhere does not bring that tool's whole definition along
  const best = ranked[0]?.points ?? 0
  const close = callable(ranked.filter((r) => r.points * 2 >= best).map((r) => r.entry))
  const far = ranked.filter((r) => r.points * 2 < best).map((r) => r.entry)
  return {
    by: 'words',
    found: close.shown.slice(0, MATCHES_MAX),
    more: [...close.shown.slice(MATCHES_MAX), ...close.rest, ...far].slice(0, 12),
    loaded: alreadyLoaded,
    topScore: best,
  }
}

/**
 * Of a set of matches, the ones shown whole: the tools the model calls itself. Library functions among them are only
 * named (their line of the index is in run_program's description); when nothing else matched, they are the ones shown.
 */
function callable(matches: readonly RosterEntry[]): { shown: RosterEntry[]; rest: RosterEntry[] } {
  const direct = matches.filter((e) => e.reach === 'call')
  return direct.length > 0 ? { shown: direct, rest: matches.filter((e) => e.reach !== 'call') } : { shown: [...matches], rest: [] }
}

/** The first sentence of a description, for a match that is only named. */
function firstSentence(text: string): string {
  const end = text.search(/[.:;。：；](?:\s|$)/u)
  const cut = end > 0 ? text.slice(0, end) : text
  return cut.length > 120 ? `${cut.slice(0, 119)}…` : cut
}

function entryText(entry: RosterEntry): string {
  const how =
    entry.reach === 'call'
      ? `use_tool {"name": "${entry.name}", "input": {…}}`
      : entry.reach === 'program'
        ? `in a program: await tool("${entry.name}", {…}); or use_tool {"name": "${entry.name}", "input": {…}}`
        : `in a routine only: await tool("${entry.name}", {…})`
  const lines = [`## ${entry.name} (${groupOf(entry.name)})`, `Call: ${how}`, entry.description]
  if (entry.brief) lines.push(`In short: ${entry.brief}`)
  lines.push(`input: ${JSON.stringify(entry.inputSchema)}`)
  return lines.join('\n')
}

export interface FoundTools {
  /** The result as text: every found tool with its description and parameters. */
  content: string
  /** The found tools the model API can load by reference; empty when one of them is reached only from programs. */
  references: string[]
}

/** The text of a search's result. */
export function foundText(matches: RosterMatches, query: string, groups: readonly string[], elsewhere?: string): FoundTools {
  const already = matches.loaded.length > 0 ? `Already in your tool list: ${matches.loaded.join(', ')}.` : ''
  if (matches.found.length === 0) {
    const none = already.length > 0 ? already : `No tool matches "${query.slice(0, 80)}".`
    const extra = elsewhere ? ` ${elsewhere}` : ''
    return { content: `${none}${extra} Search by a tool's name, by a group (${groups.join(', ')}), or by words for what the tool does.`, references: [] }
  }
  const count = matches.found.length === 1 ? '1 tool' : `${matches.found.length} tools`
  const head = matches.by === 'group' ? `The ${query.trim().toLowerCase()} group: ${count}.` : `Found ${count}.`
  const parts = [[head, already].filter((s) => s.length > 0).join(' '), ...matches.found.map(entryText)]
  if (matches.more.length > 0) parts.push(`Also matching (search by name for one): ${matches.more.map((e) => `${e.name}: ${firstSentence(e.description)}`).join('; ')}`)
  if (elsewhere) parts.push(elsewhere)
  const references = matches.found.every((e) => e.reach === 'call') ? matches.found.map((e) => e.name) : []
  return { content: parts.join('\n\n'), references }
}

/** The deferred names under their groups: "terrain: flatten_area, clear_area; computers: …". */
export function rosterIndex(names: readonly string[]): string {
  const byGroup = new Map<string, string[]>()
  for (const name of names) {
    const group = groupOf(name)
    byGroup.set(group, [...(byGroup.get(group) ?? []), name])
  }
  return [...byGroup].map(([group, members]) => `${group}: ${members.join(', ')}`).join('\n')
}

/** How the model reaches a found tool: through use_tool, or by its own name where the model API loads it. */
export type FoundBy = 'call' | 'reference'

const FIND_SCHEMA: ObjectSchema = obj({ query: must(str('Tool names ("flatten_area fill_area"), one group name ("terrain"), or words for what you want to do ("place blocks in a row").', { maxLength: QUERY_MAX_CHARS })) })
const USE_SCHEMA: ObjectSchema = { ...obj({ name: must(str('The tool\'s name, as find_tools gives it.')), input: { type: 'object', properties: {}, additionalProperties: true, description: 'The tool\'s own input, shaped as its "input" schema in the find_tools result says.' } }) }

/** The schemas the two roster tools are checked against. */
export const ROSTER_SCHEMAS = { [FIND_TOOLS]: FIND_SCHEMA, [USE_TOOL]: USE_SCHEMA } as const

/**
 * find_tools as the model is sent it. The deferred names stand in the description, so the model knows what there is
 * without a search, and a search costs one step only when it needs a tool's parameters.
 */
export function findToolsSpec(deferred: readonly string[], foundBy: FoundBy, schema: object): ToolSpec {
  const then =
    foundBy === 'reference'
      ? 'and the matching tools join your tool list: call them by name from then on (use_tool {name, input} runs one by name too).'
      : "and you get each matching tool's description and input schema. Then run the tool with use_tool {name, input}."
  return {
    name: FIND_TOOLS,
    // Chosen by blind review among three wordings (three reviewers, one fixed rubric: knows to search and how, no
    // needless searches, accuracy, clarity for a small model, economy): this one 63 of 75, a two-sentence one 62, the
    // first draft 46
    description: `Find a tool that is not in your tool list; every such tool is named below, under its group. Put tool names, a group name, or a few words for what you want to do in query, ${then}\nTools by group:\n${rosterIndex(deferred)}`,
    inputSchema: schema,
  }
}

export function useToolSpec(schema: object): ToolSpec {
  return {
    name: USE_TOOL,
    description: 'Run a tool named in find_tools\' description, by name, exactly as if you had called it. Get its input schema from find_tools first.',
    inputSchema: schema,
  }
}

/** A use_tool call as the call it stands for. `problem` says why it cannot be taken as one. */
export function unwrapCall(name: string, input: unknown): { name: string; input: unknown; via?: typeof USE_TOOL; problem?: string } {
  if (name !== USE_TOOL) return { name, input }
  // Some models write the whole input, or the inner input below, as a JSON string
  const given = repair(ROSTER_SCHEMAS[USE_TOOL], input ?? {}) as { name?: unknown; input?: unknown }
  if (typeof given.name !== 'string' || given.name.trim().length === 0) return { name, input, problem: 'use_tool needs "name": the name of the tool to run, and "input": that tool\'s input.' }
  const inner = given.name.trim()
  if (inner === USE_TOOL) return { name, input, problem: 'use_tool runs another tool; give that tool\'s name.' }
  const args: unknown = given.input ?? {}
  if (typeof args === 'string') return { name: inner, input: args, via: USE_TOOL, problem: `use_tool's "input" must be a JSON object holding ${inner}'s input, not a string.` }
  return { name: inner, input: args, via: USE_TOOL }
}
