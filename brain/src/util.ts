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
