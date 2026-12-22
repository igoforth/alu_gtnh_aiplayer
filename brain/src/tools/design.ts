// Making its own designs: the model writes a JavaScript program that runs in the sandbox and produces a blueprint
// draft (stored on the brain's side, not in the game).
// Once the owner has seen the draft and agreed, it is published as a blueprint on the server, and from then on built
// with check_blueprint / build_blueprint.
// Programs are pure computation and can't touch the world; for what the sandbox guarantees and what it doesn't see
// docs/SCRIPTS.md.
// Listing blueprints, drafts and images is one tool, list_designs; the three old names (list_blueprints, list_drafts,
// list_images) aren't in the list but still run when called.

import { BridgeError } from '../bridge/protocol.ts'
import { _ } from '../i18n/agent.ts'
import { BLUEPRINT_READ_MAX_CELLS, PLAN_PICTURE_MAX_SIDE, blueprintListing, boxInPlan, boxSize, materialLine, readPlanCells, readPlanHead } from './blueprint.ts'
import type { BlueprintData } from './blueprint.ts'
import { nameOf } from './format.ts'
import { DesignBusyError, PROGRAM_TIMEOUT_MAX_MS, PreviewError, SCHEMATIC_MAX_BYTES, blockCount, isValidDraftName, kindKey, materialsOf, renderPreview, toSchematic } from '../design/index.ts'
import type { Axis, DesignWorkspace, Draft, DraftSummary, ProgramRun } from '../design/index.ts'
import { GridError, cropGrid, gridFromDraft, kindKey as blockKey, legendLines, renderView } from '../render/index.ts'
import type { BlockKind, VoxelGrid } from '../render/index.ts'
import { VIEW_PARAMS, looksFor, looksForTable, pictureResult, toImage, viewSpec, viewWords } from './pictures.ts'
import { bool, int, obj, str } from './schema.ts'
import { DEFAULT_RESULT_MAX_CHARS, ToolFailure, fail } from './types.ts'
import type { Tool, ToolContext, ToolResult } from './types.ts'
import { errorText } from '../util.ts'

export const PROGRAM_MAX_CHARS = 20_000
/**
 * The highest value the schema allows for start_routine's minutes parameter (seven days); the real limit is the one
 * the owner set on the panel.
 */
export const ROUTINE_MINUTES_SCHEMA_MAX = 7 * 24 * 60
/**
 * The longest a run_program program may take, including the time it waits for query results (the model's turn is
 * waiting for it).
 */
export const PROGRAM_WALL_MAX_MS = 90_000
/** About how many characters of cells a preview draws at a time. */
export const PREVIEW_BUDGET_CHARS = 4200
/** The preview that comes along after a program has run: only when the draft is small. */
const AUTO_PREVIEW_BUDGET_CHARS = 1500
const MATERIALS_SHOWN = 24

function workspace(ctx: ToolContext): DesignWorkspace {
  if (!ctx.design) throw new ToolFailure('Writing programs and drafts is not set up on this brain.')
  return ctx.design
}

function sizeText(size: { x: number; y: number; z: number }): string {
  return `${size.x}×${size.y}×${size.z}`
}

function summaryText(d: DraftSummary): string {
  return `${sizeText(d.size)} (x east-west × y up × z north-south), ${d.blocks} block(s) of ${d.kinds} kind(s)`
}

/**
 * When no slicing direction is given: along the thinnest direction (the fewest slices). When equal, by y (top views
 * layer by layer).
 * Upright pixel art is only one block thick, so this way one slice is the whole picture instead of dozens of layers
 * of one row each.
 */
function thinnestAxis(draft: Draft): Axis {
  const { x, y, z } = draft.size
  return y <= x && y <= z ? 'y' : z <= x ? 'z' : 'x'
}

/** Material list: how many of each kind, with the display name (when it can be found). */
function materialLines(design: DesignWorkspace, draft: Draft): string[] {
  const all = materialsOf(draft)
  const lines = all.slice(0, MATERIALS_SHOWN).map((m) => {
    const name = design.nameOf(m)
    return `- ${m.count}× ${kindKey(m)}${name ? ` "${name}"` : ''}`
  })
  if (all.length > MATERIALS_SHOWN) {
    const rest = all.slice(MATERIALS_SHOWN)
    lines.push(`- … and ${rest.length} more kinds (${rest.reduce((n, m) => n + m.count, 0)} blocks)`)
  }
  return lines
}

function programFailure(run: ProgramRun, timeoutMs: number): string {
  const o = run.outcome
  switch (o.status) {
    case 'error': {
      const e = o.error
      const where = e.line !== undefined ? ` at line ${e.line}${e.column !== undefined ? `, column ${e.column}` : ''}` : ''
      const lines = [`The program failed${where}: ${e.name}: ${e.message}`]
      if (e.source) lines.push(e.source)
      if (e.frames && e.frames.length > 0) lines.push(`Call stack${e.frames.length >= 6 ? ' (innermost 6 frames)' : ''}: ${e.frames.join('; ')}`)
      lines.push('Nothing was saved. Fix the program and run it again.')
      return lines.join('\n')
    }
    case 'timeout':
      return `The program was stopped: it ran longer than ${timeoutMs / 1000} s. Nothing was saved. Look for a loop that never ends, or do less work per run (a longer "timeout" is allowed, up to ${PROGRAM_TIMEOUT_MAX_MS / 1000} s).`
    case 'memory':
      return 'The program was stopped: it used too much memory. Nothing was saved. Keep less in memory at once (smaller arrays, a smaller blueprint or image).'
    case 'output':
      return 'The program was stopped: it produced too much output. Nothing was saved. Log less, and save smaller or simpler drafts.'
    case 'stopped':
      return 'The program was stopped before it finished. Nothing was saved.'
    case 'crashed':
      return `The program could not be run: ${o.detail ?? 'the sandbox process ended unexpectedly'}. Nothing was saved.`
    case 'ok':
      return ''
  }
}

/**
 * About how many characters the note "the return value was cut" takes: subtracted first when working out how much
 * room is left for the return value.
 */
const CUT_NOTE_CHARS = 360

/**
 * Writes the value a program returned as the part shown to the model. total is its original length, room is how much
 * still fits into this result.
 * When it doesn't fit, only the beginning is given, stating how many characters there are in all, how many were given
 * and how to get the rest. Cutting it silently would make the model take half a result for the whole.
 */
export function returnedText(value: string, total: number, room: number, limit: string): string {
  if (total <= value.length && value.length <= room) return `Returned: ${value}`
  const shown = value.slice(0, Math.max(0, room))
  return (
    `Returned (CUT: this is only the first ${shown.length} of ${total} characters; ${limit}. ` +
    `To get the rest, return less at a time: pick the fields you need from r.data, narrow the tool call with its own filters or its page argument, or return a later slice of the text): ${shown}`
  )
}

/**
 * The sentence after the log when a program's log is full. dropped is the number of entries that weren't kept (or of
 * which only the beginning was).
 */
export function logFullNote(dropped: number, logChars: number): string {
  return `… (the log is full: it holds ${logChars} characters in all, so ${dropped} log line(s) after this point were cut short or dropped. Log less, or return what you need)`
}

export const runProgramTool: Tool = {
  name: 'run_program',
  description:
    'Run a JavaScript program you write, in a sandbox, and get its result in this turn: design blueprint drafts, read image pixels, calculate, or look many things up at once with await tool(name, input) (query tools only; it cannot start tasks). The code is the body of an async function; "return" a value to see it. Read the "design" manual for the API (drafts, images) and the "routines" manual for tool().',
  inputSchema: obj(
    {
      code: str('The program: JavaScript statements (the body of an async function). No import or require.', { maxLength: PROGRAM_MAX_CHARS }),
      timeout: int('Seconds it may run before it is stopped (default 10).', { min: 1, max: PROGRAM_TIMEOUT_MAX_MS / 1000 }),
    },
    ['code'],
  ),
  async run(ctx, i: { code: string; timeout?: number }): Promise<ToolResult | string> {
    const design = workspace(ctx)
    let run: ProgramRun
    const timeoutMs = (i.timeout ?? 10) * 1000
    // How much of the return value is given at most: follows the "limit for a single tool result" setting, as much as
    // the model sees when calling a tool directly
    const resultMax = ctx.maxResultChars?.() ?? DEFAULT_RESULT_MAX_CHARS
    try {
      const query = ctx.queryFromProgram
      ctx.hooks.programStarted?.(i.code)
      run = await design.run(i.code, {
        timeoutMs,
        valueChars: resultMax,
        ...(ctx.programSlot !== undefined ? { slot: ctx.programSlot } : {}),
        // Programs can call lookup tools; the whole program, waiting for results included, has a total time limit and
        // stops when it is reached
        hooks: { signal: AbortSignal.timeout(PROGRAM_WALL_MAX_MS), ...(query ? { onCall: (call) => query(call.name, call.input) } : {}) },
      })
      ctx.hooks.programEnded?.({ ok: run.outcome.status === 'ok', note: run.outcome.status })
    } catch (e) {
      ctx.hooks.programEnded?.({ ok: false, note: errorText(e) })
      if (e instanceof DesignBusyError) return fail('Another program of yours is still running. Wait for it to finish.')
      throw e
    }
    const o = run.outcome
    const out: string[] = []
    if (o.status === 'ok') out.push(`The program finished in ${(o.durationMs / 1000).toFixed(1)} s.`)
    else out.push(programFailure(run, timeoutMs))
    if (o.logs.length > 0 || o.logDropped > 0) {
      out.push(`Log:\n${o.logs.join('\n')}${o.logDropped > 0 ? `\n${logFullNote(o.logDropped, design.logChars)}` : ''}`)
    }
    if (o.status !== 'ok') return fail(out.join('\n'))
    if (o.value !== undefined) {
      // The whole result (with the log before it) stays within the limit: the part of the return value that doesn't
      // fit is cut here with a note, rather than leaving it to the outer layer to cut in the middle
      const total = o.valueLength ?? o.value.length
      const used = out.reduce((n, part) => n + part.length + 1, 0) + 'Returned: '.length
      const fits = total <= o.value.length && used + o.value.length <= resultMax
      const room = fits ? o.value.length : resultMax - used - CUT_NOTE_CHARS
      out.push(returnedText(o.value, total, room, `one result holds at most ${resultMax} characters${out.length > 1 ? ', the log above included' : ''}`))
    }

    for (const r of run.rejected) out.push(`Draft "${r.name}" was NOT saved: ${r.reason}.`)
    for (const saved of run.saved) {
      const record = design.drafts.get(saved.name)
      if (!record) continue
      out.push(`Saved draft "${saved.name}": ${summaryText(saved)}. It is only a draft on the brain: nothing is in the game yet.`)
      out.push('Materials:', ...materialLines(design, record.draft))
      // A small draft comes with its preview right away, saving a round trip; for a large one it chooses what to look
      // at with view_draft
      const preview = renderPreview(record.draft, { along: thinnestAxis(record.draft), budget: AUTO_PREVIEW_BUDGET_CHARS, nameOf: (k) => design.nameOf(k) })
      if (!/^Not drawn:|^Only /m.test(preview)) out.push(preview)
      else out.push(`It is too big to show whole here: look at it with view_draft (name "${saved.name}").`)
      if (ctx.canSeeImages?.() === true) out.push(`To see what it looks like, view_draft with name "${saved.name}" and picture "iso".`)
    }
    if (run.saved.length > 0) {
      // Helpers have no publish_draft: one hands its draft back to the talk line, and publishing and building are the
      // work line's business once the owner has agreed
      out.push(
        ctx.helper !== undefined
          ? 'Check the design. The talk line sees only what you hand back: put in the draft\'s name, what it looks like, what it needs and where it would go. Publishing and building it are for the worker, once your owner agrees.'
          : 'Check the design, then tell your owner what it looks like, what it needs and where you would build it. Publish it with publish_draft only after they agree.',
      )
    }
    return out.join('\n')
  },
}

export const startRoutine: Tool = {
  name: 'start_routine',
  description:
    'Start a JavaScript program that runs in the background and acts: it calls your tools with await tool(name, input), and a tool that starts a task returns when the task has ended; await wait(seconds) pauses it. Many similar steps (moving every item of a list, a chain of crafts) fit in one routine instead of one tool call each: its calls cost no model call, and there is no limit on how many it makes. The library functions listed under run_program can be called here too. It returns at once; you are woken with its log when it finishes, fails or is stopped. Details: routines manual.',
  inputSchema: obj(
    {
      code: str('The program: JavaScript statements (the body of an async function).', { maxLength: PROGRAM_MAX_CHARS }),
      name: str('A few words saying what it does (shown to your owner).', { maxLength: 60 }),
      minutes: int('Stop it if it has not finished after this many minutes. The default and the longest allowed are set by your owner; the result says how long it may run.', { min: 1, max: ROUTINE_MINUTES_SCHEMA_MAX }),
    },
    ['code'],
  ),
  async run(ctx, i: { code: string; name?: string; minutes?: number }): Promise<ToolResult | string> {
    if (!ctx.routines) return fail('Routines are not set up on this brain.')
    const res = ctx.routines.start(i.code, { ...(i.name !== undefined ? { name: i.name } : {}), ...(i.minutes !== undefined ? { minutes: i.minutes } : {}) })
    return 'error' in res ? fail(res.error) : res.started
  },
}

export const routineStatus: Tool = {
  name: 'routine_status',
  description: 'How your routine is doing: running or how it ended, the step it is waiting for, its last tool calls and its log.',
  inputSchema: obj({}),
  async run(ctx) {
    if (!ctx.routines) return fail('Routines are not set up on this brain.')
    return ctx.routines.status() ?? 'No routine has been started since the brain came up.'
  },
}

export const stopRoutine: Tool = {
  name: 'stop_routine',
  description: 'Stop your running routine and cancel the task it is waiting for. What it already did stays done.',
  inputSchema: obj({}),
  async run(ctx) {
    if (!ctx.routines) return fail('Routines are not set up on this brain.')
    return ctx.routines.stop() ? 'The routine was stopped. Where it stopped and its log come to you as an event.' : 'No routine is running.'
  },
}

/** Images uploaded by the owner: the text for the model and the list for programs. */
function imageListing(design: DesignWorkspace): { text: string; images: { name: string; width: number; height: number }[] } {
  const images = design.images.list().map((i) => ({ name: i.name, width: i.width, height: i.height }))
  const text =
    images.length === 0
      ? _('There are no images. Your owner can upload some on the "Schematics" page of the control panel.')
      : `${images.length} image(s) (name: width×height in pixels):\n${images.map((i) => `- ${i.name}: ${i.width}×${i.height}`).join('\n')}`
  return { text, images }
}

/** Drafts its programs saved: the text for the model and the list for programs. */
function draftListing(ctx: ToolContext, design: DesignWorkspace): { text: string; drafts: DraftSummary[] } {
  const drafts = design.drafts.list()
  if (drafts.length === 0) return { text: 'There are no drafts. A program saves one with blueprint(...).save(name) (see the "design" manual).', drafts }
  const age = (at: number): string => {
    const minutes = Math.max(0, Math.round((ctx.now() - at) / 60_000))
    return minutes < 60 ? `${minutes} min ago` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} days ago`
  }
  return { text: `${drafts.length} draft(s), newest first:\n${drafts.map((d) => `- ${d.name}: ${summaryText(d)}, saved ${age(d.savedAt)}`).join('\n')}`, drafts }
}

/**
 * An old name: not in the list sent to the model (merged into list_designs), but it still runs when a program or an
 * old note calls it.
 */
export const listImages: Tool = {
  name: 'list_images',
  description:
    'List the images your owner uploaded on the panel (for pixel art or as a reference): name and size in pixels. A program reads one with image(name).',
  inputSchema: obj({}),
  async run(ctx): Promise<ToolResult> {
    const listing = imageListing(workspace(ctx))
    return { content: listing.text, data: { images: listing.images } }
  },
}

/** An old name, as above. */
export const listDrafts: Tool = {
  name: 'list_drafts',
  description:
    'List the blueprint drafts your programs saved: name, size and number of blocks. Drafts live on the brain, not in the game; publish_draft turns one into a blueprint on the server.',
  inputSchema: obj({}),
  async run(ctx): Promise<ToolResult> {
    const listing = draftListing(ctx, workspace(ctx))
    return { content: listing.text, data: { drafts: listing.drafts } }
  },
}

export const DESIGN_KINDS = ['blueprints', 'drafts', 'images'] as const
type DesignKind = (typeof DESIGN_KINDS)[number]

/**
 * Lists the three things that can be built from or designed with: blueprints on the server, drafts on the brain's
 * side, images uploaded by the owner.
 * Without kind all three are listed; when one of them can't be (not connected to the game, or this brain has no
 * directory configured for designs), that part says so truthfully and the others are listed as usual.
 */
export const listDesigns: Tool = {
  name: 'list_designs',
  description:
    'List what there is to build from and to design with. "blueprints": the Schematica .schematic files on the game server that build_blueprint builds from (name, size, number of blocks; a file that cannot be read is listed with the reason). "drafts": the blueprint drafts your programs saved on the brain (name, size, blocks; publish_draft turns one into a blueprint). "images": what your owner uploaded on the panel for pixel art or as a reference (name, size in pixels; a program reads one with image(name)).',
  inputSchema: obj({ kind: str('Only this kind. Omit for all three.', { enum: [...DESIGN_KINDS] }) }),
  async run(ctx, i: { kind?: DesignKind }): Promise<ToolResult> {
    const parts: string[] = []
    const data: { blueprints?: unknown[]; drafts?: unknown[]; images?: unknown[] } = {}
    for (const kind of i.kind ? [i.kind] : DESIGN_KINDS) {
      if (kind === 'blueprints') {
        try {
          const listing = await blueprintListing(ctx)
          parts.push(listing.text)
          data.blueprints = listing.blueprints
        } catch (e) {
          // When only blueprints were asked for the error is reported as usual; when listing all three, one that
          // can't be listed shouldn't block the other two
          if (i.kind !== undefined || !(e instanceof BridgeError)) throw e
          parts.push(`The blueprints on the game server could not be listed (${e.code}: ${e.message}).`)
        }
        continue
      }
      if (!ctx.design) {
        if (i.kind !== undefined) return fail('Writing programs and drafts is not set up on this brain.')
        if (kind === 'drafts') parts.push('Drafts and images: writing programs and drafts is not set up on this brain.')
        continue
      }
      if (kind === 'drafts') {
        const listing = draftListing(ctx, ctx.design)
        parts.push(listing.text)
        data.drafts = listing.drafts
      } else {
        const listing = imageListing(ctx.design)
        parts.push(listing.text)
        data.images = listing.images
      }
    }
    return { content: parts.join('\n'), data }
  },
}

interface ViewInput {
  name: string
  blueprint?: boolean
  along?: string
  x1?: number
  x2?: number
  y1?: number
  y2?: number
  z1?: number
  z2?: number
  program?: boolean
  picture?: string
  from?: string
  layer?: number
}

const coordinate = int(undefined, { min: 0 })

const VIEW_DRAFT_TEXT =
  'Look at a blueprint draft, or with "blueprint" a blueprint on the server: size, materials, and its cells drawn in characters, slice by slice. x1..x2, y1..y2, z1..z2 show only that part (cells count from 0).'
/** The parameters view_draft has whether or not the model can see images (the text half). */
const viewDraftTextParams = {
  name: str('Draft or blueprint name, as list_designs shows it.', { maxLength: 80 }),
  blueprint: bool('true: a blueprint on the game server, not a draft.'),
  along: str('Slice along y (layers, bottom up), z (upright slices seen from the south) or x (upright, seen from the west). Default: the thinnest way.', { enum: ['x', 'y', 'z'] }),
  x1: coordinate,
  x2: coordinate,
  y1: coordinate,
  y2: coordinate,
  z1: coordinate,
  z2: coordinate,
  program: bool('true: also show the program that made it.'),
}

/**
 * Looks at a draft. The text half (size, material list, character drawing, the program that made it) is useful to
 * everyone, so it stays in the list when the model can't see images,
 * only with a description and parameters that don't mention pictures (textOnly); the three parameters for drawing a
 * picture are only given to models that can see images. The same function runs either way.
 */
export const viewDraft: Tool = {
  name: 'view_draft',
  picture: true,
  textOnly: { description: VIEW_DRAFT_TEXT, inputSchema: obj(viewDraftTextParams, ['name']) },
  description: `${VIEW_DRAFT_TEXT} Give "picture" for a drawing instead of characters (pictures manual).`,
  inputSchema: obj(
    {
      ...viewDraftTextParams,
      picture: { ...VIEW_PARAMS.view, description: `Get a picture instead of characters. ${VIEW_PARAMS.view.description}`.replace(' (default)', '') },
      from: VIEW_PARAMS.from,
      layer: int('For picture "layer": which layer (y, from 0).', { min: 0 }),
    },
    ['name'],
  ),
  async run(ctx, i: ViewInput): Promise<ToolResult | string> {
    if (i.blueprint === true) return viewBlueprint(ctx, i)
    const design = workspace(ctx)
    const record = design.drafts.get(i.name.trim())
    if (!record) return fail(`There is no draft named "${i.name.trim()}". list_designs shows the ones there are.`)
    const { draft } = record
    // data: the half for programs (size and material list; what each cell is, a program knows itself for a draft it
    // drew)
    const data = { name: draft.name, size: draft.size, blocks: blockCount(draft), materials: materialsOf(draft).map((m) => ({ id: m.id, meta: m.meta, ...(design.nameOf(m) ? { name: design.nameOf(m) } : {}), count: m.count })) }
    const head = `Draft "${draft.name}": ${sizeText(draft.size)} (x east-west × y up × z north-south), ${blockCount(draft)} block(s) of ${draft.kinds.length} kind(s). It is a draft on the brain, not in the game.`
    const box = Object.fromEntries((['x1', 'x2', 'y1', 'y2', 'z1', 'z2'] as const).flatMap((k) => (i[k] === undefined ? [] : [[k, i[k]]])))
    const preview = (): string => renderPreview(draft, { along: (i.along as Axis | undefined) ?? thinnestAxis(draft), box, budget: PREVIEW_BUDGET_CHARS, nameOf: (k) => design.nameOf(k) })
    const program = i.program ? [record.program !== undefined ? `Program that made it:\n${record.program}` : 'The program that made it was not kept.'] : []
    try {
      if (i.picture !== undefined) {
        const grid = cropGrid(gridFromDraft(draft), box)
        const spec = viewSpec({ view: i.picture, from: i.from, layer: i.layer }, grid, (layer) => layer - grid.origin.y)
        // Text on the picture is ASCII only: when the name has other characters it isn't written
        const picture = renderView(grid, looksForTable(design.colors()), spec, { title: /^[\x20-\x7e]+$/.test(draft.name) ? `Draft "${draft.name}"` : 'Draft' })
        const words = viewWords(spec, grid)
        const result = pictureResult(
          ctx,
          [
            head,
            ...(ctx.canSeeImages?.() === true ? [`Picture: ${words}, ${picture.width}×${picture.height} px, 1 block = ${picture.cell} px.`] : []),
            `${spec.view === 'layer' ? 'In that layer' : 'In it'} (most common first):`,
            ...legendLines(picture.legend, (k) => design.nameOf(k)),
            'The picture is a schematic drawing made from block colours, not what it will look like in the game: use it for shape and looks; the materials list is what counts.',
            ...program,
          ],
          toImage(picture, `${words} of the draft "${draft.name}"`, grid),
          () => [preview()],
        )
        return { ...result, data }
      }
      // The preview has already cropped itself to its budget; it must not be cut again in the middle by the "limit
      // for a single tool result"
      return { content: [head, 'Materials:', ...materialLines(design, draft), preview(), ...program].join('\n'), data, keepWhole: true }
    } catch (e) {
      if (e instanceof PreviewError || e instanceof GridError) return fail(`${e.message}.`)
      throw e
    }
  },
}

/**
 * For a text preview the part that was read has to go back into a box the size of the whole blueprint (so the
 * coordinates match): the box has at most this many cells (the body accepts blueprints of at most 4,000,000 blocks).
 */
const PLAN_TEXT_MAX_CELLS = 4_000_000

/**
 * Puts the part that was read (grid) into a draft the size of the whole blueprint, for the character preview and the
 * material count (the same drawing and the same coordinates as drafts).
 * In a draft's cells n means kinds[n - 1], while the box's kinds[0] is air: without that one the indexes match.
 */
function planDraft(name: string, size: { x: number; y: number; z: number }, grid: VoxelGrid): Draft {
  const kinds = grid.kinds.slice(1).map((k) => ({ id: k.id, meta: k.meta }))
  const o = grid.origin
  const s = grid.size
  if (o.x === 0 && o.y === 0 && o.z === 0 && s.x === size.x && s.y === size.y && s.z === size.z) return { name, size, kinds, cells: grid.cells }
  const cells = new Uint16Array(size.x * size.y * size.z)
  for (let y = 0; y < s.y; y++) {
    for (let z = 0; z < s.z; z++) {
      const from = (y * s.z + z) * s.x
      cells.set(grid.cells.subarray(from, from + s.x), o.x + ((o.y + y) * size.z + o.z + z) * size.x)
    }
  }
  return { name, size, kinds, cells }
}

/**
 * view_draft with blueprint: true: a blueprint on the server, looked at the same way as a draft (character drawing,
 * the four pictures). The cells are asked from the body (blueprint.read, in several reads for a large one), and
 * the material list is the body's (with the reasons why some have to be placed by a person). A picture has at most
 * PLAN_PICTURE_MAX_SIDE blocks per side; for larger ones it says so and has the model choose a part with x1..z2.
 */
async function viewBlueprint(ctx: ToolContext, i: ViewInput): Promise<ToolResult | string> {
  const name = i.name.trim().replace(/\.schematic$/i, '')
  const head = await readPlanHead(ctx.bridge, name)
  const { size } = head
  // Display names: the names the body gives are matched to the local ones (as in read_blueprint's material list)
  const given = new Map(head.materials.map((m) => [blockKey(m), m.name]))
  const names = (k: BlockKind): string | undefined => nameOf({ id: k.id, meta: k.meta, name: given.get(blockKey(k)) }) ?? ctx.design?.nameOf(k)
  const byHand = head.materials.filter((m) => m.byHand !== undefined).reduce((n, m) => n + m.count, 0)
  const top = `Blueprint "${head.name}" (on the game server): ${sizeText(size)} (x east-west × y up × z north-south), ${head.blocks} block(s) of ${head.materials.length} kind(s)${byHand > 0 ? `, ${byHand} of them for a player to place by hand` : ''}.`
  // data: the half for programs (size and material list; read_blueprint tells what each cell is)
  const data: BlueprintData = head
  const program = i.program ? ['A blueprint on the server keeps no program; read_blueprint gives its cells.'] : []
  const asked = Object.fromEntries((['x1', 'x2', 'y1', 'y2', 'z1', 'z2'] as const).flatMap((k) => (i[k] === undefined ? [] : [[k, i[k]]])))
  try {
    const box = boxInPlan(size, asked)
    const part = boxSize(box)
    if (i.picture !== undefined && Math.max(part.x, part.y, part.z) > PLAN_PICTURE_MAX_SIDE) {
      const wide = (['x', 'y', 'z'] as const).filter((a) => part[a] > PLAN_PICTURE_MAX_SIDE)
      return fail(
        `${top}\nThat is ${sizeText(part)}; one picture shows at most ${PLAN_PICTURE_MAX_SIDE} blocks on a side. Give ${wide.map((a) => `${a}1 and ${a}2`).join(', ')} (counted from 0 at its lowest corner) to look at a part, for instance ${wide.map((a) => `${a}1: ${box[`${a}1`]}, ${a}2: ${box[`${a}1`] + PLAN_PICTURE_MAX_SIDE - 1}`).join(', ')}.`,
      )
    }
    const tooBig = `It is too big to draw in characters here (${size.x * size.y * size.z} cells); read_blueprint with "from" and "to" reads its cells a part at a time.`
    if (i.picture === undefined && size.x * size.y * size.z > PLAN_TEXT_MAX_CELLS) return fail(`${top}\n${tooBig}`)
    const { grid, reads } = await readPlanCells(ctx.bridge, name, box)
    const readNote = reads > 1 ? [`It was read from the game in ${reads} parts (one read gives at most ${BLUEPRINT_READ_MAX_CELLS} cells).`] : []
    const preview = (): string => {
      if (size.x * size.y * size.z > PLAN_TEXT_MAX_CELLS) return tooBig
      const draft = planDraft(head.name, size, grid)
      // Characters are assigned from the material list of the whole blueprint: when only a part was read, the same
      // character is still the same kind of block across several looks
      return renderPreview(draft, { along: (i.along as Axis | undefined) ?? thinnestAxis(draft), box: asked, budget: PREVIEW_BUDGET_CHARS, nameOf: names, order: head.materials.map(blockKey) })
    }
    if (i.picture !== undefined) {
      const spec = viewSpec({ view: i.picture, from: i.from, layer: i.layer }, grid, (layer) => layer - grid.origin.y)
      const looks = ctx.design ? looksForTable(ctx.design.colors()) : looksFor(ctx.packdata)
      const picture = renderView(grid, looks, spec, { title: /^[\x20-\x7e]+$/.test(head.name) ? `Blueprint "${head.name}"` : 'Blueprint' })
      const words = viewWords(spec, grid)
      const result = pictureResult(
        ctx,
        [
          top,
          ...readNote,
          ...(ctx.canSeeImages?.() === true ? [`Picture: ${words}, ${picture.width}×${picture.height} px, 1 block = ${picture.cell} px.`] : []),
          `${spec.view === 'layer' ? 'In that layer' : 'In it'} (most common first):`,
          ...legendLines(picture.legend, names),
          'The picture is a schematic drawing made from block colours, not what it will look like in the game: use it for shape and looks; the materials list is what counts.',
          ...program,
        ],
        toImage(picture, `${words} of the blueprint "${head.name}"`, grid),
        () => [preview()],
      )
      return { ...result, data }
    }
    const shown = head.materials.slice(0, MATERIALS_SHOWN).map(materialLine)
    const rest = head.materials.slice(MATERIALS_SHOWN)
    if (rest.length > 0) shown.push(`- … and ${rest.length} more kinds (${rest.reduce((n, m) => n + m.count, 0)} blocks): every kind is in the result data (data.materials)`)
    return { content: [top, ...readNote, 'Materials, for the whole of it:', ...shown, preview(), ...program].join('\n'), data, keepWhole: true }
  } catch (e) {
    if (e instanceof PreviewError || e instanceof GridError) return fail(`${e.message}.`)
    throw e
  }
}

export const publishDraft: Tool = {
  name: 'publish_draft',
  description:
    'Send a draft to the game server as a blueprint (a .schematic file), so that build_blueprint (and the library function check_blueprint) can use it. A blueprint of the same name is replaced. Until it is published a draft exists only on the brain, where your owner sees it on the control panel.',
  inputSchema: obj(
    {
      name: str('Draft name as list_designs shows it.', { maxLength: 60 }),
      as: str('Name for the blueprint on the server (default: the draft name).', { maxLength: 60 }),
    },
    ['name'],
  ),
  async run(ctx, i: { name: string; as?: string }): Promise<ToolResult | string> {
    const design = workspace(ctx)
    const record = design.drafts.get(i.name.trim())
    if (!record) return fail(`There is no draft named "${i.name.trim()}". list_designs shows the ones there are.`)
    const target = (i.as ?? record.draft.name).trim()
    if (!isValidDraftName(target)) return fail(`"${target}" cannot be a blueprint name: no / \\ : * ? " < > | and no leading dot.`)
    const file = toSchematic(record.draft)
    if (file.length > SCHEMATIC_MAX_BYTES) {
      return fail(`The draft makes a ${(file.length / 1024 / 1024).toFixed(1)} MiB file; the server takes at most ${SCHEMATIC_MAX_BYTES / 1024 / 1024} MiB. Split the design into parts.`)
    }
    let saved: Awaited<ReturnType<ToolContext['bridge']['blueprintPut']>>
    try {
      saved = await ctx.bridge.blueprintPut(target, file.toString('base64'))
    } catch (e) {
      // The body doesn't accept this file: give its own words to the model; the draft is still there
      if (e instanceof BridgeError && e.code === 'bad_request') return fail(`The game server did not accept the blueprint: ${e.message}. The draft is still there.`)
      throw e
    }
    const size = saved.size ? `${sizeText(saved.size)}, ` : ''
    return (
      `Published draft "${record.draft.name}" as blueprint "${saved.name ?? target}" on the server (${size}${saved.blocks ?? blockCount(record.draft)} blocks). ` +
      `build_blueprint builds it, given name "${saved.name ?? target}" and the x, y, z where its lowest corner goes; check_blueprint (a library function, same arguments) shows beforehand what that would place, dig and leave. The draft stays on the brain until you delete it.`
    )
  },
}

export const deleteDraft: Tool = {
  name: 'delete_draft',
  description: 'Delete a blueprint draft from the brain. A blueprint already published to the server is not affected.',
  inputSchema: obj({ name: str('Draft name as list_designs shows it.', { maxLength: 60 }) }, ['name']),
  async run(ctx, i: { name: string }) {
    const removed = workspace(ctx).drafts.remove(i.name.trim())
    return removed ? `Deleted draft "${i.name.trim()}".` : fail(`There is no draft named "${i.name.trim()}". list_designs shows the ones there are.`)
  },
}
