// Everything the model can use, in three layers, and the single entry for running a call (runTool):
//
//   1. Tools: sent to the model every turn with description and parameter schema, and called by it directly. Each
//      line has its own list (docs/TALK_WORK.md):
//      the talk line's TALK_TOOLS (whispering, looking up, recording, handing over jobs and managing the work line;
//      nothing that moves the body), the work line's WORK_TOOLS (everything that operates the body,
//      plus looking up, recording and reporting to the talk line; nothing for speaking to players). The ones that
//      show pictures (Tool.picture) are only sent when the current model can see images, see modelToolSpecs.
//   2. Library functions (LIBRARY_TOOLS): not sent to the model, so they take no room in each turn's tool list. The
//      model knows about them from the index in run_program's description
//      (a line each: name, main parameters, what is in data) and calls them in the programs it writes with await
//      tool(name, args).
//   3. Old names (LEGACY_TOOLS): the former names of tools that were merged or renamed. Neither sent nor listed in the index;
//      they only keep saved routines, notes and manuals it wrote itself working.
//
// Not being in the list doesn't mean it can't be called: runTool looks a name up in all three layers, so when the
// model calls a library function or an old name directly it runs just like a tool
// (the same argument checks, the same result). Old habits, old notes and a small model's slips shouldn't turn into a
// failure.
// The exception is "the other line's business": when the talk line calls something that moves the body by name, or
// the work line something that speaks to players, it isn't run, and the reply says truthfully whose it is and what to
// do instead
// (otherLine). That isn't a restriction on its abilities: there is only one body, so by structure only the work line
// operates it.
// Helpers sent off by the talk line (agent/helpers.ts) have a third list, HELPER_TOOLS: looking up only, changing
// nothing. Speaking, handing over jobs, moving the body and recording things (memory, lists, manuals, base methods,
// reminders) called by name likewise aren't run, and the reply says so; whether to record or say something is decided
// by the talk line once it has what the helper handed back.
//
// Before adding a tool to a list, consider: what the general abilities (walking, digging and placing, using items,
// opening GUIs and clicking slots, storing and retrieving, writing programs) plus the model's own head can do
// doesn't become a dedicated tool; "look up and calculate" becomes a library function. test/tool-list.test.ts has a
// test on the number of characters that keeps the list from growing back.

import { BridgeError } from '../bridge/protocol.ts'
import type { ClosedScreen } from '../bridge/protocol.ts'
import { t } from '../i18n/agent.ts'
import type { ToolSpec } from '../llm/index.ts'
import { buildBlueprint, checkBlueprint, listBlueprints, readBlueprint } from './blueprint.ts'
import { say, whisper } from './chat.ts'
import { craftItem, findInContainers, findInContainersOldName, findItem, findMachines, findRecipes, processItems } from './crafting.ts'
import { totalMaterials } from './materials.ts'
import { productionPlan, productionPlanOldName } from './production.ts'
import { deleteDraft, listDesigns, listDrafts, listImages, publishDraft, viewDraft } from './design.ts'
import { routineStatus, runProgramTool, startRoutine, stopRoutine } from './programs.ts'
import { reportProblem } from './feedback.ts'
import { clip, closedScreenText, dataForPrograms } from './format.ts'
import { joined } from './parts.ts'
import { ask, helperStatus, startHelper } from './helpers.ts'
import { computerEdit, computerScreen, computerShell } from './computers.ts'
import { holdKeys, pressKey } from './keys.ts'
import { recentChat, report, stopWork, tellWorker, tellWorkerOldName, workerStatus, workerStatusOldName } from './lines.ts'
import { readGuide } from './guide.ts'
import { readLog } from './log.ts'
import { listManuals, readManual, writeManual } from './manuals.ts'
import { forget, remember, setReminder } from './memory.ts'
import { baseMethods, setBaseMethod } from './methods.ts'
import { todo } from './todo.ts'
import { watch } from './watchers.ts'
import { shareWaypoint } from './waypoints.ts'
import {
  findBlocks,
  getPlayerPosition,
  getStatus,
  inspectBlock,
  inspectEntity,
  inspectItem,
  lookAround,
  probeBlock,
  traceNetwork,
  scanArea,
} from './observe.ts'
import { viewArea, viewImage } from './pictures.ts'
import { questBook } from './quest-actions.ts'
import { findQuests, getQuest, listQuestLines } from './quests.ts'
import { FIND_TOOLS, LOADED, ROSTER_SCHEMAS, TOOL_GROUPS, USE_TOOL, findToolsSpec, foundText, searchRoster, unwrapCall, useToolSpec } from './roster.ts'
import type { FoundBy, RosterEntry, RosterMatches } from './roster.ts'
import { repair, validate } from './schema.ts'
import type { Schema } from './schema.ts'
import { listContainers, listDrawers, listStock } from './storage.ts'
import { cancelOrder, listOffers, listOrders, orderItems } from './orders.ts'
import { listEntities } from './entities.ts'
import {
  cancelTask,
  clearArea,
  collectItems,
  depositItems,
  digBlocks,
  fillArea,
  flattenArea,
  followPlayer,
  giveItems,
  goHome,
  goTo,
  goToPlayer,
  haulItems,
  joinTeam,
  listHomes,
  placeBlocks,
  runCommand,
  setHome,
  taskStatus,
  useItem,
  withdrawItems,
  attack,
} from './tasks.ts'
import { clearSeenScreensForBot, clickSlot, closeScreen, openScreen, useControl } from './screen.ts'
import { checkStructure, findStructure, readBlocks } from './structures.ts'
import { DEFAULT_RESULT_MAX_CHARS, ToolFailure } from './types.ts'
import type { LineName, Tool, ToolContext, ToolLine, ToolResult } from './types.ts'
import { errorText } from '../util.ts'

export type { SquadAccess, ChatLogAccess, FeedbackAccess, HelperAccess, LineName, TalkAccess, ToolLine, WorkerAccess, ManualAccess, MemoryAccess, ProgramToolResult, ReminderAccess, RoutineAccess, Tool, ToolContext, ToolHooks, ToolImage, ToolResult } from './types.ts'
export type { WatcherAccess } from './watchers.ts'
export { squadTools } from './squad.ts'
export { ASK_MAX_CHARS, HELPERS_MAX, HELPER_TASK_MAX_CHARS } from './helpers.ts'
export { DEFAULT_RESULT_MAX_CHARS } from './types.ts'
export { FIND_TOOLS, LOADED, TOOL_GROUPS, USE_TOOL, groupOf, unwrapCall } from './roster.ts'
export type { FoundBy } from './roster.ts'
export { QuestProgressCache } from './quest-progress.ts'
export { SurroundingsCache } from './recipe-book.ts'

/**
 * The work line's tools: everything that operates the body (tasks, GUIs, routines, commands, storing, crafting and
 * processing), plus looking up, memory, manuals, the feedback book, and report for reporting to the talk line.
 * Nothing for speaking to players (the talk line does that) and no reminders (a reminder that comes due wakes the
 * talk line).
 * The three with picture depend on the model (modelToolSpecs): view_area and view_image are only sent to models that
 * can see images, and view_draft gets the text-only description when the model can't.
 */
export const WORK_TOOLS: readonly Tool[] = [
  report,
  getStatus,
  lookAround,
  scanArea,
  viewArea,
  inspectBlock,
  traceNetwork,
  inspectItem,
  findBlocks,
  listContainers,
  inspectEntity,
  goTo,
  goToPlayer,
  followPlayer,
  goHome,
  runCommand,
  flattenArea,
  clearArea,
  fillArea,
  digBlocks,
  placeBlocks,
  listDesigns,
  buildBlueprint,
  runProgramTool,
  startRoutine,
  routineStatus,
  stopRoutine,
  startHelper,
  helperStatus,
  viewImage,
  viewDraft,
  publishDraft,
  deleteDraft,
  depositItems,
  withdrawItems,
  orderItems,
  cancelOrder,
  collectItems,
  giveItems,
  useItem,
  attack,
  openScreen,
  clickSlot,
  useControl,
  closeScreen,
  pressKey,
  holdKeys,
  computerShell,
  computerEdit,
  computerScreen,
  findItem,
  findRecipes,
  findInContainers,
  listOffers,
  listOrders,
  findMachines,
  craftItem,
  processItems,
  findQuests,
  getQuest,
  questBook,
  readGuide,
  taskStatus,
  cancelTask,
  remember,
  forget,
  setReminder,
  watch,
  baseMethods,
  setBaseMethod,
  todo,
  listManuals,
  readManual,
  writeManual,
  reportProblem,
]

/**
 * The talk line's tools: the three for speaking in the game (say for public chat, whisper for whispers,
 * share_waypoint for places; text it writes without calling a tool is only for the owner on the panel), the three for
 * handing over jobs and managing the work line, ask and helper_status, and what it needs to answer in one call or to
 * keep its own records: where the body is and what is around it, where a player is, what an item is called and where
 * the stock of it lies, the body's tasks, the chat and the log, memory, reminders, base methods, the to-do list,
 * manuals, the feedback book.
 * Everything that takes looking up and working out (recipes, quests, the guide, scanning the world, containers,
 * machines, designs, programs) is a helper's: the talk line says what it wants to know with ask, and the helper has
 * those tools. Nothing that moves the body: it hands those things to the work line with tell_work_line.
 */
export const TALK_TOOLS: readonly Tool[] = [
  say,
  whisper,
  shareWaypoint,
  tellWorker,
  workerStatus,
  stopWork,
  ask,
  helperStatus,
  getStatus,
  lookAround,
  inspectEntity,
  findItem,
  findInContainers,
  taskStatus,
  recentChat,
  readLog,
  remember,
  forget,
  setReminder,
  watch,
  baseMethods,
  setBaseMethod,
  todo,
  listManuals,
  readManual,
  writeManual,
  reportProblem,
]

/**
 * What the talk line may call by name without its being in the list: reading a saved production plan (its "current
 * state" names the plans there are), and the old names of tools that are in its list.
 */
const TALK_BY_NAME: readonly string[] = [productionPlan.name, productionPlanOldName.name, findInContainersOldName.name, tellWorkerOldName.name, workerStatusOldName.name]

/**
 * The helpers' tools: everything the talk line has that only looks up and changes nothing (the world, chest stock,
 * recipes, the quest book, the guide, manuals, pictures, base methods, the body's tasks and how the work line is
 * doing),
 * run_program (programs can only look things up too; drawing blueprint drafts is here as well) and the feedback book
 * (it reports tool problems to the maintainers and isn't her memory; when a tool goes wrong, the helper is the one
 * with the call records at hand).
 * Two of the computer tools are here for what they read (a screen, a file); what they would type they refuse for a
 * helper themselves.
 * Not included: speaking, handing over jobs and halting, sending off more helpers, memory, reminders, recording and
 * changing base methods, the to-do list, writing manuals, and anything that moves the body or publishes or deletes
 * drafts.
 * It is an explicit list rather than "the talk line's minus a few": a tool that changes things, added to the talk
 * line later, won't slip in here unnoticed.
 */
export const HELPER_TOOLS: readonly Tool[] = [
  workerStatus,
  getStatus,
  lookAround,
  scanArea,
  viewArea,
  inspectBlock,
  traceNetwork,
  inspectItem,
  findBlocks,
  listContainers,
  inspectEntity,
  listDesigns,
  runProgramTool,
  viewImage,
  viewDraft,
  findItem,
  findRecipes,
  findInContainers,
  listOffers,
  listOrders,
  findMachines,
  findQuests,
  getQuest,
  readGuide,
  taskStatus,
  computerEdit,
  computerScreen,
  baseMethods,
  listManuals,
  readManual,
  reportProblem,
]

/** The list each line sends to the model. */
export const LINE_TOOLS: Record<LineName, readonly Tool[]> = { talk: TALK_TOOLS, work: WORK_TOOLS }

/**
 * The tools of both lines together (each only once). For places that don't distinguish lines: tests, and the tools'
 * own unit tests.
 */
export const ALL_TOOLS: readonly Tool[] = [...TALK_TOOLS, ...WORK_TOOLS.filter((t) => !TALK_TOOLS.includes(t))]

/**
 * Library functions: not sent to the model, so they take no room in each turn's tool list; called in the programs it
 * writes with await tool(name, args), which returns { ok, text, data }.
 * Things like "look something up and calculate with the result" belong here. Each must have a brief (its line in the
 * index) and structured data.
 * Those that only look go into QUERY_TOOLS below (and can also be called in run_program); one that starts a task
 * (haul_items) can only be called in a routine.
 */
export const LIBRARY_TOOLS: readonly Tool[] = [
  recentChat,
  readLog,
  listStock,
  listDrawers,
  listEntities,
  listQuestLines,
  probeBlock,
  checkBlueprint,
  readBlueprint,
  haulItems,
  readBlocks,
  findStructure,
  checkStructure,
  totalMaterials,
  productionPlan,
]

/**
 * Old names: tools that were merged (listing blueprints / drafts / images became list_designs; setting a home /
 * listing homes / joining a team became run_command) or renamed (find_in_storage became find_in_containers, tell_worker
 * became tell_work_line, worker_status became work_line_status).
 * Neither sent to the model nor listed in the library index; they run as usual from programs and when the model calls
 * them directly, so that saved routines and notes keep working.
 */
export const LEGACY_TOOLS: readonly Tool[] = [getPlayerPosition, listBlueprints, listDrafts, listImages, setHome, listHomes, joinTeam, productionPlanOldName, findInContainersOldName, tellWorkerOldName, workerStatusOldName]

/**
 * Everything that can be called by name: the model's tools plus library functions and old names. tool() in programs
 * and the model's direct calls look in this same table.
 */
export function programTools(tools: readonly Tool[]): Tool[] {
  return [...tools, ...[...LIBRARY_TOOLS, ...LEGACY_TOOLS].filter((hidden) => !tools.some((t) => t.name === hidden.name))]
}

/**
 * Library functions that start a task: they aren't "looking only", so run_program can't call them, only routines can.
 */
const LIBRARY_TASKS: readonly string[] = [haulItems.name]

/**
 * Those that only look and don't touch: run_program programs can call them (such a program runs to its end within the
 * model's turn and can't go starting tasks).
 * Those that start tasks, speak, send commands or change memory aren't included: they need start_routine (a
 * background routine).
 */
export const QUERY_TOOLS: readonly string[] = [
  'get_status',
  'look_around',
  'scan_area',
  'view_area',
  'inspect_block',
  'trace_network',
  'inspect_item',
  'find_blocks',
  'list_containers',
  'list_offers',
  'list_orders',
  'inspect_entity',
  'get_player_position',
  'list_designs',
  'view_image',
  'view_draft',
  'find_item',
  'find_recipes',
  'find_in_containers',
  'find_machines',
  'find_quests',
  'get_quest',
  'read_guide',
  'task_status',
  'base_methods',
  'list_manuals',
  'read_manual',
  ...LIBRARY_TOOLS.map((t) => t.name).filter((name) => !LIBRARY_TASKS.includes(name)),
  // Old names that only look things up
  'list_blueprints',
  'list_drafts',
  'list_images',
  'list_homes',
  'production_plan',
  'find_in_storage',
]

/**
 * What the list sent to the model depends on: whether the current model can see images, and which line it is (the
 * library index of the talk line and of helpers has only functions that just look things up).
 */
export interface ModelView {
  canSee: boolean
  line?: ToolLine
  /** How this model reaches a tool it found: through use_tool ('call', the default), or by reference. */
  foundBy?: FoundBy
}

/**
 * Whether this tool is in the list for this model. Picture tools aren't when the model can't see images (unless they
 * have a text-only description).
 */
function listedFor(tool: Tool, view: ModelView): boolean {
  return view.canSee || tool.picture !== true || tool.textOnly !== undefined
}

/**
 * What the library index contains: LIBRARY_TOOLS, plus picture tools that aren't in the list because the model can't
 * see images (the text and data they give are still available).
 */
export function libraryFor(tools: readonly Tool[], view: ModelView): Tool[] {
  // The talk line runs no programs: what takes a program is a helper's (ask)
  if (view.line === 'talk') return []
  const queryOnly = view.line === 'helper'
  const library = LIBRARY_TOOLS.filter((lib) => !tools.some((t) => t.name === lib.name)).filter((lib) => !queryOnly || QUERY_TOOLS.includes(lib.name))
  return [...library, ...tools.filter((t) => !listedFor(t, view))]
}

/**
 * Tools for speaking in the game (the talk line's say, whisper and share_waypoint). In the extra wrap-up step after a turn reached
 * its step limit, only these run (agent.ts):
 * that step is only for telling people how far things got and what the result is.
 */
export const SPEAKING_TOOLS: readonly string[] = [say.name, whisper.name, shareWaypoint.name]
/** The talk line's alone: speaking in the game, managing the work line, sending off helpers. */
const TALK_ONLY: readonly string[] = [...SPEAKING_TOOLS, tellWorker.name, tellWorkerOldName.name, workerStatus.name, workerStatusOldName.name, stopWork.name, ask.name]
/** Sending helpers off and looking at them: the two lines', never a helper's (there is a single level). */
const SENDING: readonly string[] = [ask.name, startHelper.name, helperStatus.name]
/**
 * Those of which a helper is told truthfully "this records things, which the talk line decides": memory, reminders,
 * base methods, the to-do list, writing manuals.
 */
const RECORDING: readonly string[] = [remember.name, forget.name, setReminder.name, watch.name, setBaseMethod.name, todo.name, writeManual.name]

/**
 * Whether this name is the other line's business. If so, the sentence returned to the model (it isn't run); if not,
 * undefined (it is looked up and run as usual).
 * - Talk line: can call what is in its list and what only looks; what moves the body or changes things in the game
 *   (tasks, GUIs, routines, commands, publishing blueprints, …) is the work line's.
 * - Work line: speaking to players, reminders, the three that manage it and the two that send off helpers are the
 *   talk line's.
 * - Helpers: can call what is in their list and what only looks; recording things, speaking and handing over jobs,
 *   and moving the body each have their own sentence.
 */
export function otherLine(line: ToolLine, name: string): string | undefined {
  if (line === 'helper') {
    if (HELPER_TOOLS.some((t) => t.name === name) || QUERY_TOOLS.includes(name)) return undefined
    if (RECORDING.includes(name)) return `Not done: "${name}" records something, and what gets kept is for the line that sent you to decide. Put what is worth keeping in what you hand back.`
    if (TALK_ONLY.includes(name) || SENDING.includes(name)) return `Not done: "${name}" is not a helper's tool. What you write last goes back to the line that sent you.`
    if ([...WORK_TOOLS, ...LIBRARY_TOOLS, ...LEGACY_TOOLS].some((t) => t.name === name)) {
      return `Not done: "${name}" acts with the body or changes something (publishing or deleting a draft included), and only the work line does that. Say in what you hand back what should be done.`
    }
    return undefined
  }
  if (line === 'talk') {
    if (TALK_TOOLS.some((t) => t.name === name) || TALK_BY_NAME.includes(name)) return undefined
    if (name === startHelper.name) return `Not done: the talk line's way to a helper is ask.`
    if (name === runProgramTool.name || QUERY_TOOLS.includes(name)) return `Not done: "${name}" is a helper's tool, not the talk line's. Put what you want to know to ask: a helper looks it up with ${name}.`
    if ([...WORK_TOOLS, ...LIBRARY_TOOLS, ...LEGACY_TOOLS].some((t) => t.name === name)) {
      return `Not done: "${name}" acts with the body, and only the work line does that: hand it over with tell_work_line (the work line has ${name}).`
    }
    return undefined
  }
  if (!TALK_ONLY.includes(name)) return undefined
  if (SPEAKING_TOOLS.includes(name)) return `Not done: "${name}" is not yours: the talk line speaks to players. Tell it in the text that ends your turn, or with report.`
  if (name === ask.name) return `Not done: "ask" is the talk line's; start_helper sends a helper.`
  return `Not done: "${name}" is the talk line's tool; to tell the talk line something, use report.`
}

/**
 * A run_program program called a name that no tool, library function or old name has (a typo, a guess): says so, with
 * the names closest to it among those a program there can call. undefined when the name is a real tool; the caller
 * then says whose it is.
 */
export function noSuchToolInProgram(name: string): string | undefined {
  if ([...ALL_TOOLS, ...LIBRARY_TOOLS, ...LEGACY_TOOLS].some((tool) => tool.name === name)) return undefined
  const lookups = QUERY_TOOLS.filter((query) => !LEGACY_TOOLS.some((old) => old.name === query))
  const words = new Set(name.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 2))
  const close = lookups
    .map((query) => ({ query, distance: editDistance(name.toLowerCase(), query), shared: query.split('_').filter((word) => words.has(word)).length }))
    .filter((c) => c.shared > 0 || c.distance <= Math.max(2, Math.floor(c.query.length / 3)))
    .sort((a, b) => b.shared - a.shared || a.distance - b.distance)
    .slice(0, 4)
    .map((c) => c.query)
  return `There is no tool named "${name}".${close.length > 0 ? ` The closest a program here can call: ${close.join(', ')}.` : ''} The "programs" manual lists them all.`
}

/** How many single-character changes turn one name into the other. */
function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_unused, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
    row = next
  }
  return row[b.length]!
}

export const LIBRARY_INDEX_HEAD =
  'Library calls: await tool(name,input). Read .text; compute with .data. Index: name {input}: purpose -> data'

/**
 * The index of library functions: it follows run_program's description, and is how the model knows these functions
 * exist (start_routine's description points here instead of repeating it).
 * A line each (Tool.brief). The whole index is at most 2200 characters (watched by test/tool-list.test.ts; the real
 * gate is the test on the total size of the list): it is sent every turn,
 * and a long one would spend what moving tools out of the list saved. The details of each function's parameters and
 * data are in the "Library functions" section of the programs manual.
 */
export function libraryIndex(tools: readonly Tool[], view: ModelView): string {
  return [LIBRARY_INDEX_HEAD, ...libraryFor(tools, view).map((t) => `- ${t.name} ${t.brief ?? ''}`.trimEnd())].join('\n')
}

/**
 * The parameter schema sent to the model: without the keys that don't help in "calling this tool correctly", which
 * are additionalProperties:false (extra fields are ignored anyway),
 * minLength:1 on strings (an empty string is still stopped by the check and explained) and an empty required. Across
 * the list these come to over three thousand characters, sent every turn.
 * The check still uses the tool's own complete schema (runTool), so behavior is the same.
 * Descriptions are keys marked with N_() where the tool is defined: they are translated here, for each request, into
 * the bot's language at that moment.
 */
export function schemaForModel(schema: Schema): Record<string, unknown> {
  const described = <T extends { description?: string }>(s: T): T => (s.description ? { ...s, description: t(s.description) } : s)
  switch (schema.type) {
    case 'object': {
      const out: Record<string, unknown> = { type: 'object' }
      if (schema.description) out.description = t(schema.description)
      out.properties = Object.fromEntries(Object.entries(schema.properties).map(([key, sub]) => [key, schemaForModel(sub)]))
      if (schema.required && schema.required.length > 0) out.required = schema.required
      if (schema.additionalProperties === true) out.additionalProperties = true
      return out
    }
    case 'array':
      return { ...described(schema), items: schemaForModel(schema.items) }
    case 'string': {
      const shown = described(schema)
      const { minLength, ...rest } = shown
      return minLength === 1 ? rest : { ...shown }
    }
    default:
      return { ...described(schema) }
  }
}

/**
 * The tool list sent to the model (each tool's name, description and parameter schema), which differs a little from
 * the tools' own definitions:
 *   - picture tools (view_area, view_image) are only given to models that can see images; the text half of view_draft
 *     is useful to all, so without images it gets a description that doesn't mention pictures;
 *   - run_program's description is followed by the index of library functions;
 *   - the parameter schemas are the slimmed ones (schemaForModel).
 */
export function modelToolSpecs(tools: readonly Tool[], view: ModelView): ToolSpec[] {
  const specs: ToolSpec[] = []
  for (const tool of tools) {
    if (!listedFor(tool, view)) continue
    const shown = !view.canSee && tool.picture === true && tool.textOnly ? tool.textOnly : tool
    const text = t(shown.description)
    const description = tool.name === runProgramTool.name ? `${text}\n${libraryIndex(tools, view)}` : text
    specs.push({ name: tool.name, description, inputSchema: schemaForModel(shown.inputSchema) })
  }
  return specs
}

/** A line's tools as the model gets them: the ones in its list, and the ones it finds by searching. */
export interface LineToolSpecs {
  /** Sent with every request: the loaded tools, then find_tools and use_tool when anything is deferred. */
  tools: ToolSpec[]
  /** The deferred tools' definitions, for a model API that loads them on demand itself. */
  deferred: ToolSpec[]
}

/**
 * Splits a line's list (modelToolSpecs) into what is always sent and what is found by searching (roster.ts). Without a
 * line there is no roster, and everything is sent.
 */
export function lineToolSpecs(tools: readonly Tool[], view: ModelView): LineToolSpecs {
  const all = modelToolSpecs(tools, view)
  if (view.line === undefined) return { tools: all, deferred: [] }
  const loaded = LOADED[view.line]
  const deferred = all.filter((spec) => !loaded.includes(spec.name))
  if (deferred.length === 0) return { tools: all, deferred: [] }
  return {
    tools: [
      ...all.filter((spec) => loaded.includes(spec.name)),
      findToolsSpec(deferred.map((spec) => spec.name), view.foundBy ?? 'call', schemaForModel(ROSTER_SCHEMAS[FIND_TOOLS])),
      useToolSpec(schemaForModel(ROSTER_SCHEMAS[USE_TOOL])),
    ],
    deferred,
  }
}

/** What find_tools searches for this line: its deferred tools, then the library functions its programs can call. */
function rosterEntries(tools: readonly Tool[], view: ModelView): { entries: RosterEntry[]; loaded: string[] } {
  const specs = lineToolSpecs(tools, view)
  const entries: RosterEntry[] = specs.deferred.map((spec) => ({ ...spec, reach: 'call' }))
  for (const lib of libraryFor(tools, view)) {
    if (entries.some((e) => e.name === lib.name)) continue
    entries.push({
      name: lib.name,
      description: t(lib.description),
      inputSchema: schemaForModel(lib.inputSchema),
      ...(lib.brief !== undefined ? { brief: lib.brief } : {}),
      reach: LIBRARY_TASKS.includes(lib.name) ? 'routine' : 'program',
    })
  }
  return { entries, loaded: specs.tools.map((spec) => spec.name) }
}

/**
 * When a search finds nothing on this line (or only a weak word hit while another line has a much stronger match),
 * checks the tools outside this line and says truthfully where those live and how to reach them.
 */
function otherLineHint(view: ModelView, ownNames: ReadonlySet<string>, ownMatches: RosterMatches, query: string): { text: string; exact: boolean } | undefined {
  if (view.line === undefined) return undefined
  const empty = ownMatches.found.length === 0 && ownMatches.loaded.length === 0
  if (!empty && ownMatches.by !== 'words') return undefined
  const pool = [...ALL_TOOLS, ...LIBRARY_TOOLS.filter((lib) => !ALL_TOOLS.some((tool) => tool.name === lib.name))]
    .filter((tool) => !ownNames.has(tool.name) && listedFor(tool, view))
    .map((tool): RosterEntry => ({
      name: tool.name,
      description: t(tool.description),
      inputSchema: schemaForModel(tool.inputSchema),
      ...(tool.brief !== undefined ? { brief: tool.brief } : {}),
      reach: 'call',
    }))
  const other = searchRoster(pool, [], query)
  if (other.found.length === 0) return undefined
  const exactOther = other.by === 'names'
  const strongWords = other.by === 'words' && (other.topScore ?? 0) >= Math.max(10, (ownMatches.topScore ?? 0) * 2)
  if (!empty && !exactOther && !strongWords) return undefined
  const exact = exactOther && (other.found.every((e) => e.name.includes('_')) || (ownMatches.topScore ?? 0) < 10)
  const names = other.found.slice(0, 4).map((e) => e.name)
  if (view.line === 'talk') {
    const viaAsk = names.filter((n) => n === runProgramTool.name || QUERY_TOOLS.includes(n))
    const viaWork = names.filter((n) => !viaAsk.includes(n))
    const text = [
      ...(viaWork.length > 0 ? [`On the work line (hand over with tell_work_line): ${viaWork.join(', ')}.`] : []),
      ...(viaAsk.length > 0 ? [`Helper tools (put the question to ask): ${viaAsk.join(', ')}.`] : []),
    ].join(' ')
    return { text, exact }
  }
  if (view.line === 'work') {
    const speaking = names.filter((n) => SPEAKING_TOOLS.includes(n))
    const rest = names.filter((n) => !speaking.includes(n))
    const text = [
      ...(speaking.length > 0 ? [`On the talk line (it speaks to players; tell it with report or in the text that ends your turn): ${speaking.join(', ')}.`] : []),
      ...(rest.length > 0 ? [`On the talk line: ${rest.join(', ')}${rest.includes(ask.name) ? ' (use start_helper to send a helper)' : ''}.`] : []),
    ].join(' ')
    return { text, exact }
  }
  return { text: `Not a helper's tool (a helper only looks things up; say what should be done in what you hand back): ${names.join(', ')}.`, exact }
}

/** Runs find_tools: searches this line's roster and gives what it found as text and as references. */
function findTools(tools: readonly Tool[], view: ModelView, input: unknown): ToolResult {
  const checked = validate(ROSTER_SCHEMAS[FIND_TOOLS], input)
  if (!checked.ok) return { content: `Invalid arguments for ${FIND_TOOLS}: ${checked.errors.join('; ')}`, isError: true }
  const { query } = checked.value as { query: string }
  const { entries, loaded } = rosterEntries(tools, view)
  const groups = Object.keys(TOOL_GROUPS).filter((group) => entries.some((e) => TOOL_GROUPS[group]!.includes(e.name)))
  const matches = searchRoster(entries, loaded, query)
  const ownNames = new Set([...loaded, ...entries.map((e) => e.name), ...(view.line === 'talk' ? TALK_BY_NAME : [])])
  const hint = otherLineHint(view, ownNames, matches, query)
  // Exact snake_case tool name(s) of another line (e.g. "find_recipes" or "probe_block" on talk): don't dump unrelated
  // schemas that happened to share one word like "find" or "block".
  const shown = hint?.exact ? { by: 'names' as const, found: [], more: [], loaded: [] } : matches
  const found = foundText(shown, query, groups, hint?.text)
  return { content: found.content, keepWhole: true, ...(found.references.length > 0 ? { toolReferences: found.references } : {}) }
}

/** bridge error code → an additional explanation for the model. */
const BRIDGE_HINTS: Record<string, string> = {
  disconnected: 'The brain is not connected to the game server right now. Nothing in the game can be done until it reconnects.',
  timeout: 'The game server did not answer in time; it may be lagging. Try again later.',
  offline: 'You are not in the game world right now.',
  denied: 'The server refused this; asking again gives the same answer.',
  not_found: 'Check the name or id.',
  bad_request: 'The arguments were rejected; fix them before trying again.',
  too_large: 'The request is too big; split it into smaller pieces.',
  busy: 'Nothing is wrong: the game server has just started and is still building its recipe index, which takes about 20 seconds. Make the same call again in a few seconds.',
}

/**
 * Under the same error code the body's message can mean several situations in which the model should do different
 * things (the messages were recorded on the real mod). The first that fits is told:
 * - denied + "too many chat lines and commands…": chat and commands came too fast; waiting a few seconds is enough,
 *   it isn't forbidden;
 * - denied + "not on the bot allow list": the bot can't use this command, and retrying is pointless;
 * - "no blueprint named", under any code: the body's own words use the protocol's method name (blueprint.list), while
 *   the model knows the tool name;
 * - too_large + "tasks may wait in the queue": the task queue is full (32 at most).
 */
const MESSAGE_HINTS: readonly { code?: string; message: RegExp; hint: string }[] = [
  { code: 'denied', message: /too many chat lines and commands/i, hint: 'You are talking and running commands too fast. Nothing is wrong: wait a few seconds, then do it once more, and say less at a time.' },
  { code: 'denied', message: /allow list/i, hint: 'You are not allowed to use this command on this server. Retrying will not help; ask a human to do it.' },
  { message: /no blueprint named/i, hint: 'list_designs shows the blueprints on the server; a name is the file name without ".schematic".' },
  { code: 'too_large', message: /queue/i, hint: 'Your task queue is full. Wait for queued tasks to finish, or cancel some, before adding more.' },
]

/** What to tell the model besides the body's own error. */
export const bridgeHint = (code: string, message: string): string | undefined =>
  MESSAGE_HINTS.find((h) => (h.code ?? code) === code && h.message.test(message))?.hint ?? BRIDGE_HINTS[code]

/**
 * A model's call as it is run: a use_tool call as the call it stands for, and the input repaired against that tool's
 * schema (schema.ts: an object, array, number or boolean the model wrote as a string). Logs and traces record this,
 * so they show what ran. runTool does the same by itself, so its callers may pass either form.
 */
export function callAsRun(tools: readonly Tool[], name: string, input: unknown): ReturnType<typeof unwrapCall> {
  const call = unwrapCall(name, input)
  if (call.problem !== undefined) return call
  const schema = call.name === FIND_TOOLS ? ROSTER_SCHEMAS[FIND_TOOLS] : programTools(tools).find((t) => t.name === call.name)?.inputSchema
  return schema === undefined ? call : { ...call, input: repair(schema, call.input ?? {}) }
}

/**
 * Runs one tool call: find the tool by name → check the arguments → run → cut the result to size.
 * Any failure becomes an isError result for the model and is never thrown outward.
 * tools are the ones sent to the model; library functions and old names needn't be passed separately and are found by
 * name all the same (see the top of this file).
 */
/** The screen an answer of the body says it closed: its own, or that of the task it started. */
function closedScreenIn(answer: unknown): ClosedScreen | undefined {
  if (answer === null || typeof answer !== 'object') return undefined
  const { closedScreen, task } = answer as { closedScreen?: ClosedScreen; task?: { closedScreen?: ClosedScreen } }
  return closedScreen ?? task?.closedScreen
}

export async function runTool(
  tools: readonly Tool[],
  ctx: ToolContext,
  name: string,
  input: unknown,
  opts: { maxResultChars?: number } = {},
): Promise<ToolResult> {
  const max = opts.maxResultChars ?? DEFAULT_RESULT_MAX_CHARS
  // The other line's business: don't run it, say truthfully whose it is. Helpers are judged by their own list
  const who: ToolLine | undefined = ctx.helper !== undefined ? 'helper' : ctx.line
  const view: ModelView = { canSee: ctx.canSeeImages?.() === true, ...(who !== undefined ? { line: who } : {}) }
  // The roster's own two: a search, and a call by name that runs as the call it names
  if (name === FIND_TOOLS && who !== undefined) return findTools(tools, view, input)
  if (name === USE_TOOL && who !== undefined) {
    const call = unwrapCall(name, input)
    if (call.problem !== undefined) return { content: call.problem, isError: true }
    return runTool(tools, ctx, call.name, call.input, opts)
  }
  const notMine = who !== undefined ? otherLine(who, name) : undefined
  if (notMine !== undefined) return { content: notMine, isError: true }
  // Look in all three layers: a library function or old name the model called directly runs as usual
  const tool = programTools(tools).find((t) => t.name === name)
  if (!tool) {
    const specs = lineToolSpecs(tools, view)
    const found = specs.deferred.length > 0 ? ` By ${FIND_TOOLS} and ${USE_TOOL}: ${specs.deferred.map((t) => t.name).join(', ')}.` : ''
    const library = libraryFor(tools, view).map((t) => t.name)
    const inPrograms = library.length > 0 ? ` Library functions (in a program: await tool(name, input)): ${library.join(', ')}.` : ''
    return { content: `There is no tool named "${name}". Your tools: ${specs.tools.map((t) => t.name).join(', ')}.${found}${inPrograms}`, isError: true }
  }
  const checked = validate(tool.inputSchema, input)
  if (!checked.ok) {
    // A tool that is not in the model's list was called on what the model remembers of it: show what it takes
    const unseen = who !== undefined && !LOADED[who].includes(name)
    const takes = unseen ? `\n${name}'s input schema: ${JSON.stringify(schemaForModel(tool.inputSchema))}` : ''
    return { content: `Invalid arguments for ${name}: ${checked.errors.join('; ')}${takes}`, isError: true }
  }
  try {
    // A screen the body closed for something this call did (a task started, another screen opened, the quest book
    // pressed): its answer says so, and so does the result, whatever the tool
    const closed: ClosedScreen[] = []
    const bridge = ctx.bridge.watching((_method, answer) => {
      const told = closedScreenIn(answer)
      if (told) {
        closed.push(told)
        clearSeenScreensForBot(ctx)
      }
    })
    const raw = await tool.run({ ...ctx, bridge }, checked.value)
    const result: ToolResult = typeof raw === 'string' ? { content: raw } : raw
    const body = result.keepWhole ? result.content : clip(result.content, max)
    const content = joined('\n', closed.map(closedScreenText), body)
    const out: ToolResult = result.isError ? { content, isError: true } : { content }
    if (result.images && result.images.length > 0) out.images = result.images
    // Native interchange formats keep their original values; ordinary observations use local display names.
    if (result.data !== undefined) out.data = tool.rawData ? result.data : dataForPrograms(result.data)
    return out
  } catch (e) {
    if (e instanceof ToolFailure) return { content: e.message, isError: true }
    if (e instanceof BridgeError) {
      const hint = bridgeHint(e.code, e.message)
      return { content: `${e.code}: ${e.message}${hint ? ` (${hint})` : ''}`, isError: true }
    }
    return { content: `${name} crashed: ${errorText(e)}`, isError: true }
  }
}
