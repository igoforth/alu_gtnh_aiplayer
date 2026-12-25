// Everything the brain has for "making its own designs": the sandbox that runs programs, blueprint drafts, and images
// the owner uploaded.
// The flow: the model writes a program → it runs in the sandbox (script/sandbox.ts) → the drafts it saved are checked
// here and written to disk → the owner looks at them on the panel and agrees → they are converted to .schematic and
// sent to the body (schematic.ts + blueprint.put) → from then on they are ordinary blueprints, built in the usual
// way.

import fs from 'node:fs'
import path from 'node:path'
import { blockColors } from '../packdata/index.ts'
import { blockColorName } from '../packdata/blocks.ts'
import { gameName } from '../packdata/names.ts'
import type { PackData } from '../packdata/index.ts'
import { DEFAULT_SANDBOX_LIMITS, runProgram } from '../script/sandbox.ts'
import type { SandboxHooks, SandboxLimits, SandboxOutcome, StoreRequest } from '../script/sandbox.ts'
import { ProgramStore, ProgramStoreError } from '../store/program-store.ts'
import { DEFAULT_RESULT_MAX_CHARS } from '../tools/types.ts'
import { DRAFT_MAX_CELLS, DRAFT_MAX_KINDS, DRAFT_MAX_SIDE, DraftError, blockCount, parseDraft } from './draft.ts'
import type { DraftKind } from './draft.ts'
import { DesignStoreError, DraftStore, IMAGE_MAX_SIDE, ImageStore } from './store.ts'
import type { DraftSummary } from './store.ts'

export { DRAFT_MAX_CELLS, DRAFT_MAX_SIDE, DraftError, blockCount, cellAt, isValidDraftName, kindKey, materialsOf, parseDraft, parseKind, storeDraft } from './draft.ts'
export type { Draft, DraftKind, Material, StoredDraft } from './draft.ts'
export { PngError, decodePng } from './png.ts'
export type { DecodedImage } from './png.ts'
export { PreviewError, renderPreview, symbolsOf } from './preview.ts'
export type { Axis, Box } from './preview.ts'
export { SCHEMATIC_MAX_BYTES, toSchematic } from './schematic.ts'
export { DRAFTS_MAX, DesignStoreError, DraftStore, IMAGES_MAX, IMAGE_MAX_BYTES, IMAGE_MAX_SIDE, IMAGE_NAME_MAX_CHARS, ImageStore, isValidImageName } from './store.ts'
export type { DraftRecord, DraftSummary, ImageInfo } from './store.ts'

/** A program may save at most this many drafts at a time. */
export const PROGRAM_MAX_DRAFTS = 8
export const PROGRAM_TIMEOUT_MAX_MS = 30_000

export interface ProgramRun {
  outcome: SandboxOutcome
  /** The drafts saved this time. */
  saved: DraftSummary[]
  /** Drafts the program wanted to save but couldn't, and why (for the model, English). */
  rejected: { name: string; reason: string }[]
}

/** The previous program hasn't finished. */
export class DesignBusyError extends Error {
  constructor() {
    super('another program is still running')
    this.name = 'DesignBusyError'
  }
}

export interface DesignOptions {
  /** The brain's data directory; drafts are in drafts/ below it and images in images/. */
  dataDir: string
  /**
   * Local packdata (item table, quest book, block color table). Without it the built-in color table is used and
   * programs have no data to look up.
   */
  packdata?: PackData
  limits?: Partial<SandboxLimits>
  now?: () => number
}

export class DesignWorkspace {
  readonly drafts: DraftStore
  readonly images: ImageStore
  private readonly packdata: PackData | undefined
  private readonly limits: SandboxLimits
  private readonly now: () => number
  /** Slots with a program running (one program at a time per slot; each of the two lines has its own). */
  private readonly running = new Set<string>()
  /** What programs keep from one run to the next (store.* in a program). */
  readonly kept: ProgramStore

  constructor(opts: DesignOptions) {
    this.drafts = new DraftStore(path.join(opts.dataDir, 'drafts'))
    this.images = new ImageStore(path.join(opts.dataDir, 'images'))
    this.packdata = opts.packdata
    this.limits = { ...DEFAULT_SANDBOX_LIMITS, ...(opts.limits ?? {}) }
    this.now = opts.now ?? Date.now
    this.kept = new ProgramStore(opts.dataDir, this.now)
  }

  /** A block's display name: from the item table if it is there, otherwise from the block color table. */
  nameOf(kind: DraftKind): string | undefined {
    const item = this.packdata?.items?.get(kind.id, kind.meta)
    if (item) return gameName(item)
    const row = blockColors(this.packdata).find((b) => b.id === kind.id && b.meta === kind.meta)
    return row ? blockColorName(row) : undefined
  }

  /** How many characters of a program's log are kept in total (used when explaining that "the log is full"). */
  get logChars(): number {
    return this.limits.logChars
  }

  /** The block color table (the panel uses it for previews too). */
  colors(): ReturnType<typeof blockColors> {
    return blockColors(this.packdata)
  }

  /**
   * Local packdata programs can query: real paths in flat-file mode; in SQLite mode (or when flat files are missing)
   * the host serializes it on demand.
   */
  private dataSources(): { files: Record<string, string>; remoteData: Record<string, () => string | undefined> } {
    const pack = this.packdata
    const dir = pack?.dir
    if (!pack || dir === undefined) return { files: {}, remoteData: {} }
    const files: Record<string, string> = {}
    const remoteData: Record<string, () => string | undefined> = {}
    const useFlat = (name: string): boolean => pack.source !== 'sqlite' && fs.existsSync(path.join(dir, name))
    const bind = (key: string, fileName: string, serialize: () => string): void => {
      if (useFlat(fileName)) files[key] = path.join(dir, fileName)
      else remoteData[key] = serialize
    }
    if (pack.items) {
      const items = pack.items
      bind('items', 'items.jsonl', () => items.all().map((i) => JSON.stringify(i)).join('\n'))
    }
    if (pack.quests) {
      const quests = pack.quests
      bind('quests', 'quests.jsonl', () => quests.all().map((q) => JSON.stringify(q)).join('\n'))
      bind('questLines', 'questlines.json', () => JSON.stringify({ lines: quests.lines }))
    }
    if (pack.structures) {
      const structures = pack.structures
      bind('structures', 'structures.jsonl', () =>
        structures.machines
          .flatMap((m) =>
            m.rows.map((r) =>
              JSON.stringify({
                id: m.id,
                meta: m.meta,
                name: m.name,
                info: m.info,
                structureInfo: m.structureInfo,
                tiers: r.tiers,
                size: r.size,
                controller: r.controller,
                blocks: r.blocks,
                palette: r.palette,
                runs: Array.from(r.runs),
              }),
            ),
          )
          .join('\n'),
      )
    }
    if (pack.carving) {
      const carving = pack.carving
      bind('carving', 'carving.jsonl', () => carving.groups.map((g) => JSON.stringify(g)).join('\n'))
    }
    return { files, remoteData }
  }

  /** One store operation from a program: the text it gets back, or why it can't be done. */
  private store(request: StoreRequest): { ok: true; text: string } | { ok: false; error: string } {
    try {
      if (request.op === 'get') return { ok: true, text: this.kept.get(request.key) ?? '' }
      if (request.op === 'delete') return { ok: true, text: String(this.kept.delete(request.key)) }
      if (request.op === 'keys') return { ok: true, text: JSON.stringify(this.kept.keys()) }
      if (request.op === 'set') this.kept.set(request.key, request.value)
      return { ok: true, text: '' }
    } catch (e) {
      if (e instanceof ProgramStoreError) return { ok: false, error: e.message }
      throw e
    }
  }

  /**
   * Runs a program in the sandbox, checks the drafts it saved and writes them to disk. Whatever happened to the
   * program itself (an error, a timeout, running out of memory) is in outcome and isn't thrown; only when the
   * previous program hasn't finished is a DesignBusyError thrown.
   * hooks: what to do when the program calls tools, and how to stop it midway (see script/sandbox.ts). background:
   * this is a background routine and doesn't take the slot for "one program at a time" (a routine runs for long and
   * must not keep the model from computing something quickly; that there is only one routine at a time is up to
   * agent/routine.ts).
   * valueChars: how many characters of the program's return value are handed back at most. The caller passes the
   * current value of the "size limit for a single tool result" setting rather than there being a separate number.
   * slot: which slot it takes. The talk line and the work line each have one and don't block each other;
   * DesignBusyError is thrown only when the previous program in the same slot hasn't finished.
   */
  async run(code: string, opts: { timeoutMs?: number; hooks?: SandboxHooks; background?: boolean; valueChars?: number; slot?: string } = {}): Promise<ProgramRun> {
    const slot = opts.slot ?? 'main'
    if (!opts.background && this.running.has(slot)) throw new DesignBusyError()
    if (!opts.background) this.running.add(slot)
    try {
      const timeoutMs = Math.min(PROGRAM_TIMEOUT_MAX_MS, Math.max(100, opts.timeoutMs ?? this.limits.timeoutMs))
      const data = this.dataSources()
      const outcome = await runProgram(
        {
          code,
          // Programs read the names in the bot's language too
          palette: this.colors().map((row) => {
            const name = blockColorName(row)
            return name !== undefined ? { ...row, name } : row
          }),
          images: this.images.list().map((i) => ({ name: i.name, width: i.width, height: i.height })),
          imagesDir: this.images.dir,
          data: data.files,
          remoteData: data.remoteData,
          program: {
            maxSide: DRAFT_MAX_SIDE,
            maxCells: DRAFT_MAX_CELLS,
            maxKinds: DRAFT_MAX_KINDS,
            maxDrafts: PROGRAM_MAX_DRAFTS,
            maxPixels: IMAGE_MAX_SIDE * IMAGE_MAX_SIDE * 4,
            valueChars: Math.max(1, Math.floor(opts.valueChars ?? DEFAULT_RESULT_MAX_CHARS)),
          },
        },
        { ...this.limits, timeoutMs },
        { onStore: (request) => this.store(request), ...opts.hooks },
      )
      const saved: DraftSummary[] = []
      const rejected: ProgramRun['rejected'] = []
      if (outcome.status === 'ok') {
        // Drafts handed over by a program can't be trusted: check each one and save only those that pass
        for (const raw of outcome.drafts.slice(0, PROGRAM_MAX_DRAFTS)) {
          const name = raw !== null && typeof raw === 'object' && typeof (raw as { name?: unknown }).name === 'string' ? (raw as { name: string }).name : '?'
          try {
            const draft = parseDraft(raw)
            if (blockCount(draft) === 0) throw new DraftError('it is empty: no block was placed in it')
            saved.push(this.drafts.save(draft, { now: this.now(), program: code }))
          } catch (e) {
            if (e instanceof DraftError) rejected.push({ name, reason: e.message })
            else if (e instanceof DesignStoreError) rejected.push({ name, reason: `there are already too many drafts: delete some with delete_draft first` })
            else throw e
          }
        }
      }
      return { outcome, saved, rejected }
    } finally {
      if (!opts.background) this.running.delete(slot)
    }
  }
}
