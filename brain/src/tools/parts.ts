// Text made of parts that may not apply, written as one ordered list of `condition && text`: the list says what is
// told and when, and these two put it together.

type Part = string | false | 0 | null | undefined | readonly string[]

/** The parts that apply, in order: what is false, missing or empty is left out, and a list's entries go in one by one. */
export function parts(...list: readonly Part[]): string[] {
  return list.flat().filter((p): p is string => Boolean(p))
}

/** The parts that apply, as one text. */
export const joined = (separator: string, ...list: readonly Part[]): string => parts(...list).join(separator)
