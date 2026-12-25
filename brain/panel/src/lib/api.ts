// Requests to the brain's /api. Every request says the panel's language (X-Panel-Lang), so the brain's answers and
// error messages come back in it. A 401 anywhere but the login means the session is gone: the shell shows the login.

import { _, currentLanguage } from '@/i18n'
import { apiUrl, botShows, isAboutBot, shownBot } from './bot'
import { createStore } from './store'
import { toast } from './toast'

export class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

/** Counts session losses (a 401 from any request but the login): the shell watches it and shows the login. */
export const authLost = createStore(0, 'shared')

export type Method = 'GET' | 'POST' | 'PUT' | 'DELETE'

/** Never settles: what waits for it is dropped with the pages of the bot it asked about. */
const never = <T>(): Promise<T> => new Promise<T>(() => {})

/**
 * Asks the brain of the bot the panel shows; `bot` names another of the squad (null: the one whose panel this is).
 * When the panel shows another bot before the answer about the one shown comes, the answer (or the failure) is not
 * given to anyone: the caller would put it under the wrong bot.
 */
// biome-ignore lint/suspicious/noExplicitAny: answers are JSON of many shapes; each caller states the one it reads
export async function api<T = any>(method: Method, path: string, body?: unknown, bot?: string | null): Promise<T> {
  const shows = botShows()
  const late = (): boolean => bot === undefined && isAboutBot(path) && botShows() !== shows
  let res: Response
  try {
    res = await fetch(apiUrl(path, bot === undefined ? shownBot() : bot), {
      method,
      credentials: 'same-origin',
      headers: { 'X-Panel-Lang': currentLanguage(), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  } catch {
    if (late()) return never()
    throw new ApiError(0, 'network', _('Cannot reach the brain process (it may not be running)'))
  }
  type Answer = { error?: { code?: string; message?: string } } | null
  let data: Answer = null
  try {
    data = (await res.json()) as Answer
  } catch {
    /* no body */
  }
  if (late()) return never()
  if (res.status === 401 && path !== '/login') {
    authLost.set((n) => n + 1)
    throw new ApiError(401, 'unauthorized', _('Your session has expired; please log in again'))
  }
  if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? 'error', data?.error?.message ?? _('Request failed ({{status}})', { status: res.status }))
  return data as T
}

/** Why something failed, in words. */
export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** A 401: the shell is showing the login, so the page says nothing about it. */
export const sessionLost = (e: unknown): boolean => e instanceof ApiError && e.status === 401

/**
 * Runs an action the viewer started: on success shows okMessage (if any), on failure shows why. Returns undefined when
 * it failed. Buttons that should be disabled while it runs use <ActButton> (components/ui.tsx), which calls this.
 */
export async function act<T>(fn: () => Promise<T>, okMessage?: string): Promise<T | undefined> {
  try {
    const result = await fn()
    if (okMessage) toast(okMessage)
    return result
  } catch (e) {
    if (!sessionLost(e)) toast(errorText(e), true)
    return undefined
  }
}

/** Reads a chosen file as base64 (without the data: prefix). */
export function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const url = String(reader.result)
      resolve(url.slice(url.indexOf(',') + 1))
    }
    reader.onerror = () => reject(new Error(_('Could not read this file')))
    reader.readAsDataURL(file)
  })
}
