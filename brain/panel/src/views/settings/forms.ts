// What the Settings forms share: the viewer's unsaved input.
//
// Unsaved input lives here, per form, outside the components: a poll, a switch to another tab or page, or another
// form's save does not wipe it. A form with a draft counts as being edited, and the data under it is not reloaded
// meanwhile.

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

export { useBusy } from '@/components/form'
