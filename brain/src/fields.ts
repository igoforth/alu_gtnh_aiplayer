// Reading JSON that may be old, hand-edited or malformed: a record is described by one reader for each of its fields,
// and a reader takes whatever is there and gives a value of the right type. A field whose reader gives undefined is
// left out, so a malformed field counts as an absent one.

import { isRecord, trimmedText } from './util.ts'

/** What a reader gives for a field without which its record means nothing (needed, ifGiven). */
const REFUSED = Symbol('refused')

type Reader = (raw: unknown) => unknown
type Shape = Record<string, Reader>

/** What a shape reads: fields whose reader may give undefined are optional. */
export type FieldsOf<S extends Shape> = {
  [K in keyof S as undefined extends ReturnType<S[K]> ? never : K]: Exclude<ReturnType<S[K]>, typeof REFUSED>
} & {
  [K in keyof S as undefined extends ReturnType<S[K]> ? K : never]?: Exclude<ReturnType<S[K]>, undefined | typeof REFUSED>
}

/** Reads a record field by field; undefined as soon as a field is refused. */
function readShape(shape: Shape, from: Record<string, unknown>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {}
  for (const [key, read] of Object.entries(shape)) {
    const value = read(from[key])
    if (value === REFUSED) return undefined
    if (value !== undefined) out[key] = value
  }
  return out
}

/** Reads a record of which no field is needed; anything that is not a record is read as an empty one. */
export const fields =
  <S extends Shape>(shape: S) =>
  (raw: unknown): FieldsOf<S> =>
    readShape(shape, isRecord(raw) ? raw : {}) as FieldsOf<S>

/** Like fields, but gives undefined for anything that is not a record, or whose needed fields are not all there. */
export const record =
  <S extends Shape>(shape: S) =>
  (raw: unknown): FieldsOf<S> | undefined =>
    isRecord(raw) ? (readShape(shape, raw) as FieldsOf<S> | undefined) : undefined

/** A field its record cannot be without. */
export const needed =
  <T>(read: (raw: unknown) => T | undefined) =>
  (raw: unknown): T | typeof REFUSED =>
    read(raw) ?? REFUSED

/** A field that may be absent, but makes its record invalid when it is there and wrong. */
export const ifGiven =
  <T>(read: (raw: unknown) => T | undefined) =>
  (raw: unknown): T | undefined | typeof REFUSED =>
    raw === undefined ? undefined : needed(read)(raw)

/** A reader with a value for what it leaves out. */
export const withDefault =
  <T>(read: (raw: unknown) => T | undefined, fallback: T) =>
  (raw: unknown): T =>
    read(raw) ?? fallback

/** Any string. */
export const string = (raw: unknown): string | undefined => (typeof raw === 'string' ? raw : undefined)
/** A string with something in it. */
export const text = (raw: unknown): string | undefined => (typeof raw === 'string' && raw.length > 0 ? raw : undefined)
export const number = (raw: unknown): number | undefined => (typeof raw === 'number' ? raw : undefined)
export const finite = (raw: unknown): number | undefined => (Number.isFinite(raw) ? (raw as number) : undefined)
/** A whole number of at least min. */
export const wholeFrom =
  (min: number) =>
  (raw: unknown): number | undefined =>
    Number.isInteger(raw) && (raw as number) >= min ? (raw as number) : undefined
/** One of the given words. */
export const oneOf =
  <const T extends string>(...words: readonly T[]) =>
  (raw: unknown): T | undefined =>
    words.find((word) => word === raw)
/** A string trimmed and cut to max characters; absent when nothing is left of it. */
export const words =
  (max = Infinity) =>
  (raw: unknown): string | undefined =>
    trimmedText(raw, max) || undefined
export const boolean = (raw: unknown): boolean | undefined => (typeof raw === 'boolean' ? raw : undefined)
/** true, or absent. */
export const flag = (raw: unknown): true | undefined => (raw === true ? true : undefined)
/** Whether it is exactly true. */
export const isTrue = (raw: unknown): boolean => raw === true

/** The entries of an array that a reader recognizes; empty when it is not an array. */
export const listOf =
  <T>(read: (raw: unknown) => T | undefined) =>
  (raw: unknown): T[] =>
    Array.isArray(raw) ? raw.map(read).filter((item) => item !== undefined) : []

/** The entries of an object whose values a reader recognizes, by name; none when it is not an object. */
export const entriesOf =
  <T>(read: (raw: unknown) => T | undefined) =>
  (raw: unknown): [name: string, value: T][] =>
    Object.entries(isRecord(raw) ? raw : {}).flatMap(([name, value]) => {
      const item = read(value)
      return item === undefined ? [] : [[name, item]]
    })

/** Like listOf, but undefined when it is not an array, or one entry of it is not recognized. */
export const everyOf =
  <T>(read: (raw: unknown) => T | undefined) =>
  (raw: unknown): T[] | undefined => {
    const list = listOf(read)(raw)
    return Array.isArray(raw) && list.length === raw.length ? list : undefined
  }

/** Like listOf, but a list with nothing in it counts as absent. */
export const someOf =
  <T>(read: (raw: unknown) => T | undefined) =>
  (raw: unknown): T[] | undefined => {
    const list = listOf(read)(raw)
    return list.length > 0 ? list : undefined
  }
