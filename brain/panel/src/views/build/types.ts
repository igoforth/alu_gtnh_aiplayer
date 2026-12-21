// What the brain's build endpoints answer (src/panel/server.ts, blueprint-view.ts), as far as this page reads them.

export interface Size {
  x: number
  y: number
  z: number
}

export type RGB = [number, number, number]

/** A draft in the list (GET /api/drafts). */
export interface DraftSummary {
  name: string
  size: Size
  blocks: number
  savedAt: number
}

export interface DraftList {
  drafts?: DraftSummary[]
  max?: number
}

/** One kind of block in what the viewer shows, with the color the sketches draw it in. */
export interface ViewedKind {
  key: string
  name: string | null
  count: number
  color: RGB
  /** false: not in the color table; the color only tells it apart. */
  colorKnown: boolean
  /** Why people have to place it (schematics only). */
  byHand?: string
}

/** GET /api/drafts/view */
export interface DraftView {
  name: string
  size: Size
  savedAt: number
  blocks: number
  kinds: ViewedKind[]
  program: string | null
}

/** A part of a schematic, in cells counted from 0 at its lowest corner. */
export interface Box {
  x1: number
  x2: number
  y1: number
  y2: number
  z1: number
  z2: number
}

/** A whole schematic's materials (GET /api/blueprints/read, and inside /api/blueprints/view). */
export interface Material {
  id: string
  meta: number
  name?: string
  count: number
  byHand?: string
}

/** GET /api/blueprints/view: read from the game when opened; a schematic wider than 256 is read one part at a time. */
export interface BlueprintView {
  name: string
  size: Size
  blocks: number
  materials?: Material[]
  box: Box
  /** Only a part of it is being viewed. */
  part: boolean
  maxSide: number
  /** Cells in the whole schematic, the most the game reads at a time, and how many reads this took. */
  cells: number
  readMax: number
  reads: number
  version?: string
  kinds: ViewedKind[]
}

/** GET /api/blueprints/read?draft=0&cells=0 */
export interface BlueprintRead {
  size: Size
  blocks: number
  materials?: Material[]
}

/** A schematic in the list (GET /api/blueprints). One the game cannot read has an error and no size. */
export interface BlueprintEntry {
  name: string
  size?: Size
  blocks?: number
  error?: string
}

export interface BlueprintList {
  blueprints?: BlueprintEntry[]
  folder?: string
  maxBytes?: number
}

export interface BlueprintUpload extends BlueprintList {
  saved?: { name?: string; size?: Size; blocks?: number }
}

/** GET /api/images */
export interface ImageInfo {
  name: string
  width: number
  height: number
  bytes: number
  uploadedAt: number
}

export interface ImageList {
  images?: ImageInfo[]
  max?: number
  maxSide?: number
}

export interface ImageUpload extends ImageList {
  saved?: { name?: string }
}

/** A multiblock machine (GET /api/structures). */
export interface Machine {
  id: string
  meta: number
  name: string
  tiers: number[]
}

export interface StructureList {
  /** false: the brain has no packdata/structures.jsonl. */
  available: boolean
  total: number
  machines: Machine[]
}

/** GET /api/structures/model: one tier's structure; the whole answer is also the 3D viewer's scene. */
export interface StructureModel {
  name: string
  tier: number
  tiers: number[]
  size: Size
  blocks: { id: string; name?: string; n: number }[]
  info: string[]
  structureInfo: string[]
}
