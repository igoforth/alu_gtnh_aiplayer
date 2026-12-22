// "View" on the panel's "Build → Blueprints" page: what a blueprint on the game server looks like. It is the same set
// as viewing a draft: the four kinds of rough pictures drawn by the brain (the same ones the model sees with
// view_draft, render/views.ts), the data for the 3D preview (render/scene.ts), and the color and count of each kind
// of block.
// Blocks are requested from the body (readPlanCells in tools/blueprint.ts: what can't be read at once is read in
// several parts); what was read is kept for a while, so changing the angle or going through the layers doesn't ask
// the game every time.
// Clicking "View" always reads afresh and gives this copy a version, which the pictures and 3D data afterwards carry.
// At most 256 blocks per side can be viewed at a time (as large as a draft): for wider blueprints the part at the
// lowest corner is given first, stating which part it is and how to change it.
// Thumbnails in the list are drawn only for blueprints that can be read at once (at most 262,144 blocks and 256 per
// side). Drawn ones stay in memory and are used without expiring for as long as the blueprint's "size-block count" in
// the list stays the same, and are reread only when it changes. The body's blueprint.read runs on the game's main
// thread, so opening the page shouldn't read every time.
//
// Kept apart from server.ts, which has only a few lines of routes pointing here.

import crypto from 'node:crypto'
import type { BridgeApi } from '../bridge/api.ts'
import { CORNERS, GridError, PICTURE_MAX_SIZE, SIDES, countKinds, isAir, kindKey, renderView } from '../render/index.ts'
import type { BlockKind, BlockLooks, Corner, Scene, Side, ViewSpec, VoxelGrid } from '../render/index.ts'
import { BLUEPRINT_READ_MAX_CELLS, PLAN_PICTURE_MAX_SIDE, boxSize, readPlanCells, readPlanHead } from '../tools/blueprint.ts'
import type { BlueprintData, PlanBox } from '../tools/blueprint.ts'
import { dataWithLocalNames, nameOf } from '../tools/format.ts'
import { N_ } from '../i18n/index.ts'
import { CAUSE_ONLY } from './data-api.ts'
import type { Reject } from './data-api.ts'

/**
 * How to view it (the four kinds of rough pictures): read from the URL. The layer number is y in the box (layers is
 * from which layer to which this box covers) and is converted to the layer number used when drawing.
 */
export function pictureRequest(q: URLSearchParams, layers: [number, number], reject: Reject): { spec: ViewSpec; size: number; plain: boolean } {
  const view = q.get('view') ?? 'iso'
  const from = q.get('from')
  let spec: ViewSpec
  if (view === 'iso') {
    if (from !== null && !(CORNERS as readonly string[]).includes(from)) return reject(400, 'bad_request', N_('For the isometric view, from is one of the four corners: {{corners}}'), { corners: CORNERS })
    spec = { view, from: (from as Corner | null) ?? 'southeast' }
  } else if (view === 'side') {
    if (from !== null && !(SIDES as readonly string[]).includes(from)) return reject(400, 'bad_request', N_('For the side view, from is one of the four sides: {{sides}}'), { sides: SIDES })
    spec = { view, from: (from as Side | null) ?? 'south' }
  } else if (view === 'layer') {
    const layer = Number(q.get('layer') ?? String(layers[0]))
    if (!Number.isInteger(layer) || layer < layers[0] || layer > layers[1]) return reject(400, 'bad_request', N_("This picture's layers are {{from}} to {{to}}"), { from: layers[0], to: layers[1] })
    spec = { view, layer: layer - layers[0] }
  } else if (view === 'top') {
    spec = { view }
  } else {
    return reject(400, 'bad_request', N_('view is one of iso, top, side, layer'))
  }
  const wanted = Number(q.get('size') ?? PICTURE_MAX_SIZE)
  const size = Number.isFinite(wanted) ? Math.max(64, Math.min(PICTURE_MAX_SIZE, Math.round(wanted))) : PICTURE_MAX_SIZE
  return { spec, size, plain: q.get('plain') === '1' }
}

/** A blueprint (or a part of one) that has been read. */
interface Loaded {
  head: BlueprintData
  box: PlanBox
  grid: VoxelGrid
  /** How many reads this part took (at most 262144 blocks each). */
  reads: number
  /** The version of this content: the same for the same content. The URLs of pictures and 3D data carry it. */
  version: string
  at: number
}

export interface BlueprintViewDeps {
  bridge: BridgeApi
  /** How blocks look on rough pictures (the same table used for drafts and for the pictures the model sees). */
  looks(): BlockLooks
  /** The display name in the local packdata (item table, color table). */
  localName(kind: BlockKind): string | undefined
  /** Data for the 3D preview (model in server.ts: with the texture atlas). */
  scene(grid: VoxelGrid, nameOf: (kind: BlockKind) => string | undefined): Scene
  reject: Reject
  now(): number
}

/** For requests with neither a version nor being a thumbnail in the list: how old a read may be and still count. */
const UNVERSIONED_FRESH_MS = 5 * 60_000
/** How many blueprints that were read are kept (each a box of at most 256×256×256 blocks). */
const LOADED_KEPT = 8
/** How many drawn pictures are kept. */
const PICTURES_KEPT = 48
const NAME_MAX_CHARS = 80

export class BlueprintViews {
  private readonly deps: BlueprintViewDeps
  /**
   * The key is "name + the range given in the URL". Promises are stored: several requests for the same blueprint at
   * once ask the game only once.
   */
  private readonly loaded = new Map<string, Promise<Loaded>>()
  private readonly pictures = new Map<string, Buffer>()
  /**
   * Thumbnails in the list: name → the blueprint's "size-block count" when it was drawn, and the pictures (by how
   * they were drawn). In memory only, and only the PNGs (not the blocks); after a brain restart everything is read
   * once more.
   */
  private readonly thumbs = new Map<string, { stamp: string; pngs: Map<string, Buffer> }>()
  /** Reads in progress for thumbnails (name + size-block count): simultaneous requests wait for the same one. */
  private readonly thumbReads = new Map<string, Promise<Loaded>>()

  constructor(deps: BlueprintViewDeps) {
    this.deps = deps
  }

  /**
   * This blueprint changed (uploaded or deleted on the panel, or overwritten by publishing a draft): discard
   * everything read and drawn.
   */
  forget(name: string): void {
    for (const key of [...this.loaded.keys()]) if (key.split('\n')[0] === name) this.loaded.delete(key)
    for (const key of [...this.pictures.keys()]) if (JSON.parse(key)[0] === name) this.pictures.delete(key)
    this.thumbs.delete(name)
  }

  /**
   * GET /api/blueprints/view?name=&x1=&z1=…: asks the game again for this blueprint (in several reads when large) and
   * returns its size, the material list of the whole, which part is being viewed, the color and count of each kind of
   * block in that part, and the version. Without a range (x1..z2, counted from 0 in the blueprint) it is the whole;
   * when it is wider than 256 blocks per side, an end that isn't given goes only up to 256 blocks.
   */
  async view(q: URLSearchParams): Promise<unknown> {
    const got = await this.load(q, { fresh: true })
    const { head, box, grid } = got
    const looks = this.deps.looks()
    const counts = countKinds(grid)
    const byHand = new Map(head.materials.filter((m) => m.byHand !== undefined).map((m) => [kindKey(m), m.byHand!]))
    const names = this.namer(head)
    const shown = boxSize(box)
    const whole = shown.x === head.size.x && shown.y === head.size.y && shown.z === head.size.z
    return {
      ...(dataWithLocalNames(head) as object),
      box,
      // Only a part is being viewed (the whole is wider than 256 blocks per side)
      part: !whole,
      maxSide: PLAN_PICTURE_MAX_SIDE,
      // How many positions the whole has, how many can be read at a time, and how many reads this part took
      cells: head.size.x * head.size.y * head.size.z,
      readMax: BLUEPRINT_READ_MAX_CELLS,
      reads: got.reads,
      version: got.version,
      // The blocks in this part: colors match the picture; for those missing from the color table, a color derived
      // from the name is given, only to tell them apart
      kinds: grid.kinds.flatMap((kind, i) => {
        if (i === 0 || counts[i] === 0) return []
        const look = looks.of(kind)
        const key = kindKey(kind)
        return [{ key, name: names(kind) ?? null, count: counts[i]!, color: look.top, colorKnown: look.source !== 'hash', ...(byHand.has(key) ? { byHand: byHand.get(key) } : {}) }]
      }),
    }
  }

  /**
   * GET /api/blueprints/picture?name=&v=&x1..z2&view=&from=&layer=&size=&plain=: the picture (PNG), the same kind the
   * model gets with view_draft.
   * Without v but with t (the "size-block count" in the list) it is a thumbnail for the list (thumbnail).
   */
  async picture(q: URLSearchParams): Promise<Buffer> {
    if (!q.has('v') && q.has('t')) return this.thumbnail(q)
    const got = await this.load(q, { version: q.get('v') ?? undefined })
    const { spec, size, plain } = pictureRequest(q, [got.box.y1, got.box.y2], this.deps.reject)
    const key = JSON.stringify([got.head.name, got.version, got.box, spec, size, plain])
    let png = this.pictures.get(key)
    if (!png) {
      try {
        png = renderView(got.grid, this.deps.looks(), spec, { maxSize: size, plain, title: /^[\x20-\x7e]+$/.test(got.head.name) ? `Blueprint "${got.head.name}"` : 'Blueprint' }).png
      } catch (e) {
        if (e instanceof GridError) return this.deps.reject(400, 'bad_request', e.message)
        throw e
      }
      this.pictures.set(key, png)
      if (this.pictures.size > PICTURES_KEPT) this.pictures.delete(this.pictures.keys().next().value!)
    }
    return png
  }

  /**
   * A thumbnail in the list (the whole blueprint): t is the blueprint's "size-block count" in the list (such as
   * 11×12×12-496). Those that can't be read at once (over 262,144 blocks) or are wider than 256 blocks per side
   * aren't drawn: the game isn't asked and the answer is 400 too_large. When already drawn and t hasn't changed it is
   * given directly, without asking the game and without expiring.
   */
  private async thumbnail(q: URLSearchParams): Promise<Buffer> {
    const reject = this.deps.reject
    const name = this.planName(q)
    const stamp = q.get('t') ?? ''
    const m = /^(\d+)×(\d+)×(\d+)-(\d+)$/.exec(stamp)
    if (!m) return reject(400, 'bad_request', N_('In a thumbnail address, t must be the "size-blocks" from the list, such as 11×12×12-496'))
    const [x, y, z] = [Number(m[1]), Number(m[2]), Number(m[3])]
    if (x * y * z > BLUEPRINT_READ_MAX_CELLS || Math.max(x, y, z) > PLAN_PICTURE_MAX_SIDE) {
      return reject(400, 'too_large', N_('A large schematic ({{x}}×{{y}}×{{z}}, {{cells}} cells) gets no thumbnail in the list: click "View" to read it'), { x, y, z, cells: x * y * z })
    }
    const { spec, size, plain } = pictureRequest(q, [0, Math.max(0, y - 1)], reject)
    const how = JSON.stringify([spec, size, plain])
    const kept = this.thumbs.get(name)
    const drawn = kept?.stamp === stamp ? kept.pngs.get(how) : undefined
    if (drawn) return drawn
    const key = `${name}\n${stamp}`
    let reading = this.thumbReads.get(key)
    if (!reading) {
      const started = this.read(name, {})
      reading = started
      this.thumbReads.set(key, started)
      started.then(
        () => this.thumbReads.delete(key),
        () => this.thumbReads.delete(key),
      )
    }
    const got = await reading
    let png: Buffer
    try {
      png = renderView(got.grid, this.deps.looks(), spec, { maxSize: size, plain, title: /^[\x20-\x7e]+$/.test(got.head.name) ? `Blueprint "${got.head.name}"` : 'Blueprint' }).png
    } catch (e) {
      if (e instanceof GridError) return reject(400, 'bad_request', CAUSE_ONLY, undefined, e)
      throw e
    }
    // Stored under the "size-block count" of what was actually read (if the list was out of date, the next request
    // with the new value will match)
    const real = `${got.head.size.x}×${got.head.size.y}×${got.head.size.z}-${got.head.blocks}`
    const entry = this.thumbs.get(name)?.stamp === real ? this.thumbs.get(name)! : { stamp: real, pngs: new Map<string, Buffer>() }
    entry.pngs.set(how, png)
    this.thumbs.set(name, entry)
    return png
  }

  /** GET /api/blueprints/model?name=&v=&x1..z2: the data for the 3D preview (the same kind as for a draft). */
  async model(q: URLSearchParams): Promise<unknown> {
    const got = await this.load(q, { version: q.get('v') ?? undefined })
    return { name: got.head.name, ...this.deps.scene(got.grid, this.namer(got.head)) }
  }

  /** A block's display name: the local one, or the one the body gave when there is none. */
  private namer(head: BlueprintData): (kind: BlockKind) => string | undefined {
    const given = new Map(head.materials.map((m) => [kindKey(m), m.name]))
    return (kind) => nameOf({ id: kind.id, meta: kind.meta, name: given.get(kindKey(kind)) }) ?? this.deps.localName(kind) ?? given.get(kindKey(kind))
  }

  /** The blueprint name in the URL (without a path; .schematic is removed when present). */
  private planName(q: URLSearchParams): string {
    const name = (q.get('name') ?? '').trim().replace(/\.schematic$/i, '')
    if (name.length === 0 || name.length > NAME_MAX_CHARS || name.includes('..') || /[/\\]/.test(name)) return this.deps.reject(400, 'bad_request', N_('The schematic name (without a path) is required'))
    return name
  }

  /**
   * Gets a part of a blueprint: with fresh it always asks the game again; when a version is given and the kept copy
   * is exactly that version, it is used directly; with neither, the kept copy is used if it is no older than five
   * minutes. Later requests wait for a read in progress instead of asking again.
   */
  private async load(q: URLSearchParams, opts: { fresh?: boolean; version?: string | undefined }): Promise<Loaded> {
    const reject = this.deps.reject
    const name = this.planName(q)
    const asked: Partial<Record<keyof PlanBox, number>> = {}
    for (const k of ['x1', 'x2', 'y1', 'y2', 'z1', 'z2'] as const) {
      const text = q.get(k)
      if (text === null || text === '') continue
      const n = Number(text)
      if (!Number.isInteger(n) || n < 0) return reject(400, 'bad_request', N_('{{name}} must be 0 or a positive whole number (a position in the schematic, counted from 0 at the lowest corner)'), { name: k })
      asked[k] = n
    }
    const key = `${name}\n${JSON.stringify(asked)}`
    const kept = this.loaded.get(key)
    if (kept && !opts.fresh) {
      const got = await kept.catch(() => undefined)
      if (got && (opts.version !== undefined ? got.version === opts.version : this.deps.now() - got.at < UNVERSIONED_FRESH_MS)) return got
    }
    const reading = this.read(name, asked)
    this.keep(key, reading)
    reading.then(
      // Once read, also store it under the actual range: when the viewer asks for pictures later it writes out all
      // six numbers (the view request may have had none)
      (got) => {
        const exact = `${name}\n${JSON.stringify(got.box)}`
        if (exact !== key) this.keep(exact, reading)
      },
      // A failed read isn't kept (the game is asked again next time)
      () => {
        if (this.loaded.get(key) === reading) this.loaded.delete(key)
      },
    )
    return reading
  }

  private keep(key: string, reading: Promise<Loaded>): void {
    this.loaded.delete(key)
    this.loaded.set(key, reading)
    if (this.loaded.size > LOADED_KEPT) this.loaded.delete(this.loaded.keys().next().value!)
  }

  private async read(name: string, asked: Partial<Record<keyof PlanBox, number>>): Promise<Loaded> {
    const reject = this.deps.reject
    const head = await readPlanHead(this.deps.bridge, name)
    const { size } = head
    if (!(size.x > 0 && size.y > 0 && size.z > 0)) return reject(502, 'bad_answer', N_('The schematic {{name}} from the game side has no size'), { name })
    // For each axis: from the given end (0 when absent) to the other given end (to the edge when absent, but at most
    // 256 blocks)
    const range = (axis: 'x' | 'y' | 'z'): [number, number] => {
      const max = size[axis] - 1
      const lo = asked[`${axis}1`] ?? 0
      const hi = Math.min(max, asked[`${axis}2`] ?? lo + PLAN_PICTURE_MAX_SIDE - 1)
      if (lo > max) return reject(400, 'bad_request', N_('{{axis}}1 is {{low}}, but this schematic\'s {{axis}} runs from 0 to {{max}}'), { axis, low: lo, max })
      if (hi < lo) return reject(400, 'bad_request', N_('{{axis}}2 ({{high}}) is less than {{axis}}1 ({{low}})'), { axis, high: hi, low: lo })
      if (hi - lo + 1 > PLAN_PICTURE_MAX_SIDE) return reject(400, 'bad_request', N_('At most {{max}} cells per side can be viewed at once; {{axis}} {{low}} to {{high}} is {{cells}} cells'), { max: PLAN_PICTURE_MAX_SIDE, axis, low: lo, high: hi, cells: hi - lo + 1 })
      return [lo, hi]
    }
    const [x1, x2] = range('x')
    const [y1, y2] = range('y')
    const [z1, z2] = range('z')
    const box = { x1, x2, y1, y2, z1, z2 }
    let cells: Awaited<ReturnType<typeof readPlanCells>>
    try {
      cells = await readPlanCells(this.deps.bridge, name, box)
    } catch (e) {
      if (e instanceof GridError) return reject(502, 'bad_answer', N_('The schematic data from the game side cannot be read: {{error}}'), undefined, e)
      throw e
    }
    const hash = crypto.createHash('sha1')
    hash.update(JSON.stringify([head, box, cells.grid.kinds.map((k) => (isAir(k) ? '' : kindKey(k)))]))
    hash.update(new Uint8Array(cells.grid.cells.buffer, cells.grid.cells.byteOffset, cells.grid.cells.byteLength))
    return { head, box, grid: cells.grid, reads: cells.reads, version: hash.digest('hex').slice(0, 16), at: this.deps.now() }
  }
}
