// What a program the model writes can use, as types: the reference for script/prelude.js, which is plain JavaScript
// evaluated inside the sandbox and so carries no types itself. Nothing here runs. test/programs.test.ts holds the two
// together: the names a program really finds on its global object are the keys of ProgramApi.
// The model reads the same thing in the "programs" manual (and "design" for drafts); docs/SCRIPTS.md is the
// maintainers' account.

/** A block: "registry:name", "registry:name/meta" (meta 0–15), { id, meta }, or null for empty. */
export type ProgramBlock = string | { id: string; meta?: number } | null

/** What await tool(name, input) gives. A failed tool doesn't throw: ok is false and text says why. */
export interface ProgramToolResult {
  ok: boolean
  /** The text the model would see calling the tool itself (cut to the limit for one tool result). */
  text: string
  /** The same result as data, never cut; undefined for the tools that have none. */
  data?: unknown
}

export interface ProgramBlueprint {
  readonly width: number
  readonly height: number
  readonly length: number
  readonly size: { x: number; y: number; z: number }
  set(x: number, y: number, z: number, block: ProgramBlock): this
  get(x: number, y: number, z: number): string | null
  fill(x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, block: ProgramBlock): this
  box(x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, block: ProgramBlock): this
  walls(x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, block: ProgramBlock): this
  line(x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, block: ProgramBlock): this
  /** Saves the current state as a draft; kept only when the program runs to its end. */
  save(name: string): this
}

export interface ProgramImage {
  readonly name: string
  readonly width: number
  readonly height: number
  /** [red, green, blue, opacity], each 0–255; (0, 0) is the top left. */
  pixel(x: number, y: number): [number, number, number, number]
  resize(width: number, height?: number): ProgramImage
}

export interface ProgramPaletteEntry {
  id: string
  meta: number
  name?: string
  color: [number, number, number]
}

/** Local packdata. Each list is read whole on first use; available() says which are on this brain. */
export interface ProgramData {
  available(): string[]
  /** Items here are written as in tool results: id is "mod:name/meta", and an id alone is meta 0 of an id with no other. */
  items(): { id: string; name: string; en?: string; ores?: string[] }[]
  item(id: string): { id: string; name: string; en?: string; ores?: string[] } | null
  quests(): unknown[]
  questLines(): unknown[]
  structures(): { id: string; name: string; tiers: number[] }[]
  structure(idOrName: string): unknown
  chiselGroups(): { group: string; ore?: string; variants: { id: string; name?: string }[] }[]
  chiselGroupsOf(id: string): { group: string; ore?: string; variants: { id: string; name?: string }[]; member: boolean }[]
}

/**
 * Values kept from one program to the next (and across brain restarts), as JSON. Each operation takes effect at
 * once, so what a program kept stays kept when it fails afterwards. Limits are in store/program-store.ts.
 */
export interface ProgramStoreApi {
  get(key: string): unknown
  set(key: string, value: unknown): void
  /** true when there was something under the name. */
  delete(key: string): boolean
  keys(): { key: string; chars: number; savedAt: number }[]
}

/** The global names a program has besides the JavaScript language's own. */
export interface ProgramApi {
  /** Writes a line to the program's log (4000 characters in all). console.log and its siblings are the same. */
  log(...values: unknown[]): void
  /** What a value is made of, without its contents: fields and their types, lists by length and what an entry holds. */
  shape(value: unknown, depth?: number): string
  /** Calls a tool or library function by name, by the same path as the model calling it. */
  tool(name: string, input?: Record<string, unknown>): Promise<ProgramToolResult>
  /** Pauses the program; the brain keeps the time. Refused when longer than the time the program has left. */
  wait(seconds: number): Promise<void>
  setTimeout(callback: (...args: unknown[]) => unknown, ms?: number, ...args: unknown[]): number
  clearTimeout(handle: number): void
  /** Always throws: repeat in a loop with wait. */
  setInterval(): never
  store: ProgramStoreApi
  data: ProgramData
  blueprint(width: number, height: number, length: number): ProgramBlueprint
  images(): { name: string; width: number; height: number }[]
  image(name: string): ProgramImage
  palette(): ProgramPaletteEntry[]
  nearestBlock(r: number, g: number, b: number, among?: ProgramBlock[]): ProgramPaletteEntry
  nearestBlock(color: [number, number, number], among?: ProgramBlock[]): ProgramPaletteEntry
}

/** The keys of ProgramApi, for the test that compares them with the sandbox's global object. */
export const PROGRAM_GLOBALS = [
  'log',
  'shape',
  'tool',
  'wait',
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'store',
  'data',
  'blueprint',
  'images',
  'image',
  'palette',
  'nearestBlock',
] as const satisfies readonly (keyof ProgramApi)[]

// Fails to compile when a key of ProgramApi is missing from the list above
type Listed = (typeof PROGRAM_GLOBALS)[number]
export type ProgramGlobalsComplete = Exclude<keyof ProgramApi, Listed> extends never ? true : never
const complete: ProgramGlobalsComplete = true
void complete
