// The player's settings (GET/PUT /api/bot), shared by the Player and Limits tabs and kept for the panel's lifetime, so
// coming back shows them at once. They are asked for each time one of the two tabs is shown, unless one of their forms
// has unsaved input.

import { act, api } from '@/lib/api'
import { createStore } from '@/lib/store'
import { editing } from './forms'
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
