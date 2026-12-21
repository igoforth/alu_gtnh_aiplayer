// What the Settings forms share: the viewer's unsaved input, and a save that disables its button while it runs.
//
// Unsaved input lives here, per form, outside the components: a poll, a switch to another tab or page, or another
// form's save does not wipe it. A form with a draft counts as being edited, and the data under it is not reloaded
// meanwhile.

import { useState } from 'react'
import { act } from '@/lib/api'
import { createStore } from '@/lib/store'

const drafts = createStore<Readonly<Record<string, object>>>({})

/**
 * A form's values: the draft when the viewer has typed something, otherwise `saved` (what the brain has). `edit`
 * merges a change into the draft, starting it from `saved`.
 */
export function useDraft<T extends object>(id: string, saved: T): [T, (patch: Partial<T>) => void, boolean] {
  const all = drafts.use()
  const draft = all[id] as T | undefined
  const edit = (patch: Partial<T>) => drafts.set((d) => ({ ...d, [id]: { ...((d[id] as T | undefined) ?? saved), ...patch } }))
  return [draft ?? saved, edit, draft !== undefined]
}

/** Forgets a form's unsaved input: it shows what the brain has again. */
export function dropDraft(id: string): void {
  drafts.set((d) => {
    if (!(id in d)) return d
    const { [id]: _dropped, ...rest } = d
    return rest
  })
}

/** Whether any of these forms has unsaved input. */
export const editing = (...ids: string[]): boolean => ids.some((id) => id in drafts.get())

/**
 * A save or other action started from a form: `busy` while it runs (its button is disabled meanwhile), the result as
 * act() gives it (lib/api.ts: shows `ok` on success, the reason on failure, undefined when it failed).
 */
export function useBusy(): [boolean, <T>(fn: () => Promise<T>, ok?: string) => Promise<T | undefined>] {
  const [busy, setBusy] = useState(false)
  const run = async <T>(fn: () => Promise<T>, ok?: string): Promise<T | undefined> => {
    setBusy(true)
    const result = await act(fn, ok)
    setBusy(false)
    return result
  }
  return [busy, run]
}
