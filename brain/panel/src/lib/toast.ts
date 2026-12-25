// The one-line notice at the bottom of the page: an action's result, or why it failed.

import { aboutBot, createStore } from './store'

export interface ToastState {
  message: string
  bad: boolean
  /** Bumped on every toast, so the same message twice still restarts the timer. */
  seq: number
}

export const toastStore = createStore<ToastState | null>(null, 'shared')

let timer: ReturnType<typeof setTimeout> | undefined

/** Shows a message for a moment: 2.5 seconds, or 6 for a failure. */
export function toast(message: string, bad = false): void {
  toastStore.set((prev) => ({ message, bad, seq: (prev?.seq ?? 0) + 1 }))
  clearTimeout(timer)
  timer = setTimeout(() => toastStore.set(null), bad ? 6000 : 2500)
}

export function hideToast(): void {
  clearTimeout(timer)
  toastStore.set(null)
}

// What it says was about the bot shown before
aboutBot(hideToast)
