type Given<T, K extends keyof T> = { [P in K]?: Exclude<T[P], undefined> }

/** The fields with these names that have a value, in this order: an optional field is left out instead of being sent as undefined. */
export function given<T extends object, K extends keyof T>(from: T, ...names: K[]): Given<T, K> {
  return Object.fromEntries(names.flatMap((name) => (from[name] === undefined ? [] : [[name, from[name]]]))) as Given<T, K>
}

/** The fields of a record except those with these names. */
export const without = (from: Record<string, unknown>, names: readonly string[]): Record<string, unknown> => Object.fromEntries(Object.entries(from).filter(([name]) => !names.includes(name)))

/** The fields that have a value: for a record written out field by field, some of which may be missing. */
export const defined = <T extends object>(from: T): Given<T, keyof T> => given(from, ...(Object.keys(from) as (keyof T)[]))
