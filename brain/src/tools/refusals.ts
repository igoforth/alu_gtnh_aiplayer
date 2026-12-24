// The errors a tool answers with words instead of throwing them on: mostly the body refusing a request.

import { BridgeError } from '../bridge/protocol.ts'
import { fail } from './types.ts'
import type { ToolResult } from './types.ts'

/** What run gives, or what told says about the error it ended with. An error told has no words for goes on up. */
export async function answered<T, R>(run: () => Promise<T>, told: (e: unknown) => R | undefined): Promise<T | R> {
  try {
    return await run()
  } catch (e) {
    const said = told(e)
    if (said === undefined) throw e
    return said
  }
}

/** What run gives, or undefined when the body answers with an error (only one that is so, when given). */
export async function unlessRefused<T>(run: () => Promise<T>, is: (e: BridgeError) => boolean = () => true): Promise<T | undefined> {
  try {
    return await run()
  } catch (e) {
    if (e instanceof BridgeError && is(e)) return undefined
    throw e
  }
}

/** The body's error codes in the model's words: a sentence, or what makes one of the body's own message. */
export type RefusalWords = Partial<Record<string, string | ((message: string) => string | undefined)>>

/** The failed result for a refusal by the body that words has something for; undefined for any other error. */
export const refusal = (words: RefusalWords) => (e: unknown): ToolResult | undefined => {
  if (!(e instanceof BridgeError)) return undefined
  const said = words[e.code]
  const text = typeof said === 'function' ? said(e.message) : said
  return text === undefined ? undefined : fail(text)
}
