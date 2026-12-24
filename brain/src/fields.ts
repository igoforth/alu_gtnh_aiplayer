// Reading JSON that may be old, hand-edited or malformed: a record is described by one reader for each of its fields,
// and a reader takes whatever is there and gives a value of the right type. A field whose reader gives undefined is
// left out, so a malformed field counts as an absent one.

import { isRecord } from './util.ts'

type Reader = (raw: unknown) => unknown
type Shape = Record<string, Reader>

/** What a shape reads: fields whose reader may give undefined are optional. */
export type FieldsOf<S extends Shape> = {
  [K in keyof S as undefined extends ReturnType<S[K]> ? never : K]: ReturnType<S[K]>
} & {
  [K in keyof S as undefined extends ReturnType<S[K]> ? K : never]?: Exclude<ReturnType<S[K]>, undefined>
}

/** Reads a record field by field; anything that is not a record is read as an empty one. */
export function fields<S extends Shape>(shape: S): (raw: unknown) => FieldsOf<S> {
  const readers = Object.entries(shape)
  return (raw) => {
    const from = isRecord(raw) ? raw : {}
    const out: Record<string, unknown> = {}
    for (const [key, read] of readers) {
      const value = read(from[key])
      if (value !== undefined) out[key] = value
    }
    return out as FieldsOf<S>
  }
}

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

/** Like listOf, but a list with nothing in it counts as absent. */
export const someOf =
  <T>(read: (raw: unknown) => T | undefined) =>
  (raw: unknown): T[] | undefined => {
    const list = listOf(read)(raw)
    return list.length > 0 ? list : undefined
  }
