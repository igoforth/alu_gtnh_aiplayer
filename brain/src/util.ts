// Small functions needed everywhere: they depend on no other module of this project, so store, packdata, render,
// design, tools and agent can all import them.

/** Whether it is a plain object (not null, not an array): the first check when reading JSON. */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** Whether it is an integer. */
export function isWhole(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v)
}

/** The strings in an array (others are dropped); empty when it isn't an array. */
export function stringsOf(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

/** A string with whitespace trimmed at both ends and cut to max characters; an empty string when it isn't a string. */
export function trimmedText(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

/** How to word an error: message for an Error, anything else converted to a string. */
export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** errorText for what fetch throws: the reason it could not connect is in the cause. */
export function fetchErrorText(e: unknown): string {
  const cause = e instanceof Error && isRecord(e.cause) ? e.cause : {}
  const detail = stringsOf([cause.code, cause.message]).filter(Boolean).join(' ')
  return detail ? `${errorText(e)}: ${detail}` : errorText(e)
}

/** The value of a JSON text; undefined when it is not JSON (no JSON text means undefined), or there is no text. */
export function parseJson(text: string | null | undefined): unknown {
  // Most columns of a recipe are empty, and raising an error for each made reading one half as slow again
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** The values of a file with one JSON text per line. Empty and broken lines are skipped: each costs only itself. */
export function parseJsonLines(text: string): unknown[] {
  return text.split('\n').map(parseJson).filter((value) => value !== undefined)
}

/** The first line, cut to max characters with "…" when too long. */
export function firstLine(text: string, max: number): string {
  const line = text.split('\n', 1)[0] ?? ''
  return line.length > max ? `${line.slice(0, max)}…` : line
}

/** The date on the host's clock: 2026-11-12. For the names of the daily files; a date the model reads is dateText (time-zone.ts). */
export function localDateKey(now: number): string {
  const d = new Date(now)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** "1 recipe", "2 recipes": counts in log lines. */
export const counted = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

/** A map that keeps only so many entries: past the limit, the one used longest ago goes. */
export class RecentMap<K, V> extends Map<K, V> {
  private readonly limit: number

  constructor(limit: number) {
    super()
    this.limit = limit
  }

  override get(key: K): V | undefined {
    const value = super.get(key)
    if (value !== undefined) {
      super.delete(key)
      super.set(key, value)
    }
    return value
  }

  override set(key: K, value: V): this {
    super.delete(key)
    super.set(key, value)
    if (this.size > this.limit) super.delete(this.keys().next().value!)
    return this
  }
}

/** Adds a value to the list a map keeps under a key. */
export function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

/** Adds to the end of a list of which only the last max entries are kept. */
export function keepLast<T>(list: T[], max: number, ...added: T[]): void {
  list.push(...added)
  if (list.length > max) list.splice(0, list.length - max)
}

/** The parts that are there, joined: a part left out by its condition (false, undefined) leaves no separator behind. */
export function joined(separator: string, parts: readonly (string | false | undefined | readonly string[])[]): string {
  return parts.flat().filter((part) => typeof part === 'string').join(separator)
}

/** Like map, but the list itself when no entry was replaced, so an unchanged list can be told by its identity. */
export function replaced<T>(list: readonly T[], change: (item: T, index: number) => T): T[] {
  const out = list.map(change)
  return out.every((item, i) => item === list[i]) ? (list as T[]) : out
}

/** Fields that may be undefined, as fields that are left out then. */
export type Defined<T> = { [K in keyof T as undefined extends T[K] ? never : K]: T[K] } & { [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined> }

/** The fields that have a value; those that are undefined are left out. */
export function defined<T extends object>(fields: T): Defined<T> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Defined<T>
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Waits for a promise, but no longer than ms: undefined when it took longer. */
export async function atMost<T>(ms: number, promise: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)))])
  } finally {
    clearTimeout(timer)
  }
}
