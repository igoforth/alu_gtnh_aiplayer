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

/** The value of a JSON text; undefined when it is not JSON (no JSON text means undefined). */
export function parseJson(text: string): unknown {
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

/** The date in local time: 2026-11-12. */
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
