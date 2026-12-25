// The player's settings (GET/PUT /api/bot), shared by the Player and Limits tabs and kept for the panel's lifetime, so
// coming back shows them at once. They are asked for each time one of the two tabs is shown, unless one of their forms
// has unsaved input.

import type { SubmitEvent } from 'react'
import { act, api } from '@/lib/api'
import { refresh } from '@/lib/data'
import { createStore } from '@/lib/store'
import { dropDraft, editing, useBusy, useDraft } from './forms'
import type { BotData } from './types'

export const botStore = createStore<BotData | null>(null)

/** The forms of the Player and Limits tabs (their draft ids). */
export const BOT_FORMS = ['bot-environment', 'bot-server', 'bot-presence', 'bot-identity', 'bot-language', 'bot-persona', 'bot-limits'] as const

export async function loadBot(): Promise<void> {
  if (editing(...BOT_FORMS) && botStore.get()) return
  const data = await act(() => api<BotData>('GET', '/bot'))
  if (data) botStore.set(data)
}

/** Saves part of the player's settings; the brain answers with all of them. */
export const saveBot = (patch: Record<string, unknown>): Promise<BotData> => api<BotData>('PUT', '/bot', patch)

/**
 * A form over part of the player's settings: its values (useDraft), whether a save is running, and the save. That sends
 * the patch, takes the settings the brain answers and forgets the form's draft; unsaved input in the other forms stays.
 */
export function useBotForm<T extends object>(id: (typeof BOT_FORMS)[number] | 'bot-job', saved: T, ok: string, refreshAfter = false) {
  const form = useDraft(id, saved)
  const [saving, run] = useBusy()
  const save = async (ev: SubmitEvent, patch: Record<string, unknown>) => {
    ev.preventDefault()
    const answer = await run(() => saveBot(patch), ok)
    if (!answer) return
    botStore.set(answer)
    dropDraft(id)
    if (refreshAfter) await refresh()
  }
  return { form, v: form[0], edit: form[1], saving, save }
}
