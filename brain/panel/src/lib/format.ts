// Times, durations and numbers, written the panel language's way.

import { _, locale } from '@/i18n'

const pad = (n: number): string => String(n).padStart(2, '0')

export const clock = (ms: number): string => {
  const d = new Date(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
export const clockShort = (ms: number): string => {
  const d = new Date(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

let dayFormat: Intl.DateTimeFormat | undefined
/** Month and day in the panel's language (12月20日, Dec 20). Made on first use: the language is known by then. */
const day = (ms: number): string => {
  dayFormat ??= new Intl.DateTimeFormat(locale(), { month: 'short', day: 'numeric' })
  return dayFormat.format(new Date(ms))
}

export const dateTime = (ms: number): string => `${day(ms)} ${clock(ms)}`
export const sameDay = (a: number, b: number): boolean => {
  const x = new Date(a)
  const y = new Date(b)
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate()
}
/** The time of day; with the date when it is not today. */
export const when = (ms: number): string => (sameDay(ms, Date.now()) ? clock(ms) : dateTime(ms))
export const dayLabel = (ms: number): string => {
  if (sameDay(ms, Date.now())) return _('Today')
  if (sameDay(ms, Date.now() - 86400000)) return _('Yesterday')
  return day(ms)
}
export const num = (n: unknown): string => (typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString(locale()) : '–')
/** Big numbers short: 181204 → 181k, 1234567 → 1.23M. Below ten thousand as they are. */
export function compact(n: unknown): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '–'
  if (n < 10000) return String(Math.round(n))
  if (n < 1e6) return `${n < 100000 ? (n / 1000).toFixed(1) : Math.round(n / 1000)}k`
  return `${(n / 1e6).toFixed(2)}M`
}
/** A stretch of time: 0.4 s, 11.8 s, 2 min 05 s, 1 h 12 min. */
export function duration(ms: unknown): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '–'
  if (ms < 950) return _('{{ms}} ms', { ms: Math.max(1, Math.round(ms)) })
  const s = ms / 1000
  if (s < 60) return _('{{s}} s', { s: s < 10 ? s.toFixed(1) : Math.round(s) })
  const m = Math.floor(s / 60)
  if (m < 60) return _('{{m}} min {{s}} s', { m, s: pad(Math.floor(s % 60)) })
  return _('{{h}} h {{m}} min', { h: Math.floor(m / 60), m: pad(m % 60) })
}
/** How long since `since` (the ticking kind, no decimals). */
export function elapsed(since: number, now = Date.now()): string {
  const s = Math.max(0, Math.floor((now - since) / 1000))
  if (s < 60) return _('{{s}} s', { s })
  const m = Math.floor(s / 60)
  if (m < 60) return _('{{m}} min {{s}} s', { m, s: pad(s % 60) })
  return _('{{h}} h {{m}} min', { h: Math.floor(m / 60), m: pad(m % 60) })
}
export const fileSize = (bytes: number): string =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KiB` : `${Number((bytes / 1024 / 1024).toFixed(1))} MiB`

type Facts = readonly (string | false | null | undefined)[]
const said = (facts: Facts): string[] => facts.filter((fact): fact is string => Boolean(fact))
/** The facts there are, with dots between them. */
export const dotted = (facts: Facts): string => said(facts).join(' · ')
/** The facts there are, with commas between them, as a sentence lists them. */
export const listed = (facts: Facts): string => said(facts).reduce((earlier, next) => (earlier ? _('{{earlier}}, {{next}}', { earlier, next }) : next), '')
