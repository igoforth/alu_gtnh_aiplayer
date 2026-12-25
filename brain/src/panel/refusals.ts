// How the panel's endpoints refuse a request: an error with an HTTP status and a message shown directly on the panel,
// and the short ways to raise one.

import { N_, TextError } from '../i18n/index.ts'
import type { Translate, Vars } from '../i18n/index.ts'
import { errorText } from '../util.ts'

/** Placeholders of a panel error. A list is joined with the request language's separator when the error is sent. */
export type PanelVars = Record<string, string | number | boolean | readonly string[]>

/** A message that is only its cause: the lower layer's error passed on as it is. */
const CAUSE_ONLY = '{{error}}'

/**
 * An error for people to read. `message` is an English key (marked with N_), translated into the request's language
 * when it is sent. A list in `vars` is joined with that language's separator; a `cause` (a lower layer's error) fills
 * the key's {{error}}, a TextError by its own key. CAUSE_ONLY as the message passes the cause on as the whole text.
 */
export class HttpError extends Error {
  status: number
  code: string
  vars: PanelVars | undefined

  constructor(status: number, code: string, message: string, vars?: PanelVars, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.status = status
    this.code = code
    this.vars = vars
  }
}

/** What was sent is not right. */
export const bad = (message: string, vars?: PanelVars, cause?: unknown): HttpError => new HttpError(400, 'bad_request', message, vars, cause)

/** The thing itself, or an error when there is none. */
const orRefuse =
  (status: number, code: string) =>
  <T>(thing: T | undefined | null, message: string, vars?: PanelVars): T => {
    if (thing === undefined || thing === null) throw new HttpError(status, code, message, vars)
    return thing
  }

/** Something the request has to carry, as its reader gave it (fields.ts). */
export const given = orRefuse(400, 'bad_request')
/** Something the request names. */
export const found = orRefuse(404, 'not_found')
/** A part this brain may have been started without. */
export const available = orRefuse(503, 'unavailable')

/** Runs a step whose refusals (errors of class `refusal`) are for people to read: they are passed on as they are. */
export function accepted<T>(refusal: abstract new (...args: never[]) => Error, code: string, step: () => T): T {
  try {
    return step()
  } catch (e) {
    throw e instanceof refusal ? new HttpError(400, code, CAUSE_ONLY, undefined, e) : e
  }
}

/** By an error code of a lower layer: the status, code and message the panel answers with. */
export type Refusals = Readonly<Record<string, readonly [status: number, code: string, message: string]>>

export function refusal(table: Refusals, code: string, vars?: PanelVars): HttpError | undefined {
  const answer = Object.hasOwn(table, code) ? table[code] : undefined
  return answer && new HttpError(...answer, vars)
}

/** What a field of a request has to be, when it is there. */
export type Check = readonly [field: string, valid: (value: unknown) => boolean, message: string, vars?: PanelVars]

/** Refuses a request for the first field it carries that is not right. */
export function check(body: Record<string, unknown>, checks: readonly Check[]): void {
  const wrong = checks.find(([field, valid]) => body[field] !== undefined && !valid(body[field]))
  if (wrong) throw bad(wrong[2], wrong[3])
}

/** A lower layer's error in one language: any error that carries its English key (TextError, ManualError) is translated. */
export function errorIn(t: Translate, e: unknown): string {
  if (e instanceof TextError) return t(e.key, e.vars)
  if (e instanceof Error && typeof (e as { key?: unknown }).key === 'string') {
    const keyed = e as Error & { key: string; vars?: Vars }
    return t(keyed.key, keyed.vars)
  }
  return errorText(e)
}

/** An HttpError's text in one language. */
export function messageIn(t: Translate, e: HttpError): string {
  const vars: Vars = {}
  for (const [name, value] of Object.entries(e.vars ?? {})) vars[name] = typeof value === 'object' ? value.join(t(N_(', '))) : value
  if (e.cause !== undefined) vars.error = errorIn(t, e.cause)
  return t(e.message, vars)
}
