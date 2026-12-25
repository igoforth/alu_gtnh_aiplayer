// The clock the model reads: the wall-clock time of the zone the owner set for the server (store/server-settings.ts),
// or the host's own zone while none is set. Everything that shows the model a time of day or a date, or reads one it
// wrote, goes through here. Names of files and the lines of the console stay on the host's clock.

/** A moment as a clock on the wall shows it. month is 1–12; weekday is 0 (Sunday) to 6; offsetMinutes is east of UTC. */
export interface WallTime {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  weekday: number
  offsetMinutes: number
}

// The zone in use: an IANA name, or '' for the host's. main.ts points this at the server's settings.
let zoneSource: () => string = () => ''
export function useTimeZone(get: () => string): void {
  zoneSource = get
}
export function currentTimeZone(): string {
  return zoneSource()
}

/** The host's zone by name ("Etc/UTC", "America/Chicago"). */
export function hostTimeZone(): string {
  return new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone
}

let listed: Map<string, string> | undefined
/** The zone names this runtime lists, by their lower-case form. */
function listedZones(): Map<string, string> {
  listed ??= new Map(['UTC', ...Intl.supportedValuesOf('timeZone')].map((name) => [name.toLowerCase(), name]))
  return listed
}

/**
 * The zone a name stands for, as it is stored: undefined when it is not an IANA zone this runtime knows. A name is
 * read without regard to case. One the runtime knows only as another name for a listed zone ("Asia/Kolkata",
 * "US/Central") is a zone too and kept as it was written. Bare offsets ("+05:30") are not zones.
 */
export function timeZoneNamed(name: string): string | undefined {
  const asked = name.trim()
  const known = listedZones().get(asked.toLowerCase())
  if (known !== undefined) return known
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(asked)) return undefined
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: asked })
    return asked
  } catch {
    return undefined
  }
}

const formats = new Map<string, Intl.DateTimeFormat>()
function formatOf(zone: string): Intl.DateTimeFormat {
  let format = formats.get(zone)
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    formats.set(zone, format)
  }
  return format
}

function hostWallTime(time: number): WallTime {
  const d = new Date(time)
  return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds(), weekday: d.getDay(), offsetMinutes: -d.getTimezoneOffset() }
}

/** What the clock of the zone shows at a moment (the zone in use when none is given). */
export function wallTime(time: number, zone: string = currentTimeZone()): WallTime {
  if (zone === '') return hostWallTime(time)
  let format: Intl.DateTimeFormat
  try {
    format = formatOf(zone)
  } catch {
    // A name a hand-edited file holds that this runtime does not know
    return hostWallTime(time)
  }
  const part: Record<string, number> = {}
  for (const p of format.formatToParts(time)) if (p.type !== 'literal') part[p.type] = Number(p.value)
  const { year = 0, month = 1, day = 1, hour = 0, minute = 0, second = 0 } = part
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second)
  return { year, month, day, hour, minute, second, weekday: new Date(asUtc).getUTCDay(), offsetMinutes: Math.round((asUtc - Math.floor(time / 1000) * 1000) / 60_000) }
}

/**
 * The moment the zone's clock shows this date and time (month is 1–12). A time the clock skips when it is set forward
 * is read as that long after the change (02:30 as 03:30); one it shows twice when it is set back, as the first of the
 * two.
 */
export function momentOf(at: { year: number; month: number; day: number; hour?: number; minute?: number; second?: number; ms?: number }, zone: string = currentTimeZone()): number {
  const { hour = 0, minute = 0, second = 0, ms = 0 } = at
  if (zone === '') return new Date(at.year, at.month - 1, at.day, hour, minute, second, ms).getTime()
  const asUtc = Date.UTC(at.year, at.month - 1, at.day, hour, minute, second, ms)
  if (Number.isNaN(asUtc)) return Number.NaN
  const offsetAt = (time: number): number => wallTime(time, zone).offsetMinutes * 60_000
  // Around a change of the clock the offset of the day before is tried first: it gives the earlier moment of a time
  // shown twice, and stands for a time that was skipped
  const before = offsetAt(asUtc - 86_400_000)
  const guess = asUtc - before
  if (offsetAt(guess) === before) return guess
  const after = offsetAt(asUtc + 86_400_000)
  const late = asUtc - after
  return offsetAt(late) === after ? late : guess
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** The zone as an offset from UTC: "UTC", "UTC+02:00", "UTC-03:30". */
export function offsetLabel(offsetMinutes: number): string {
  if (offsetMinutes === 0) return 'UTC'
  const abs = Math.abs(offsetMinutes)
  return `UTC${offsetMinutes > 0 ? '+' : '-'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/** The date: 2026-11-12. */
export function dateText(time: number, zone?: string): string {
  const w = wallTime(time, zone)
  return `${w.year}-${pad(w.month)}-${pad(w.day)}`
}

/** The time of day: 14:30, or 14:30:05 with seconds. */
export function clockText(time: number, seconds: boolean, zone?: string): string {
  const w = wallTime(time, zone)
  return `${pad(w.hour)}:${pad(w.minute)}${seconds ? `:${pad(w.second)}` : ''}`
}

/** Whether the clock shows the same date at both moments. */
export function sameDate(a: number, b: number, zone?: string): boolean {
  return dateText(a, zone) === dateText(b, zone)
}
