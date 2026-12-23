// Item names, so tool arguments that name items by id can show the name instead (lib/logmodel.ts describeArgs()).
// Names asked for are remembered, unknown ones too (they are not asked for again). One not asked for yet is undefined
// (the caller shows the id) while a short batch is gathered and asked for together; when names arrive, the components
// that show them re-render.

import { currentLanguage } from '@/i18n'
import { api } from './api'
import { aboutBot, createStore } from './store'

/** At most this many names in one request. */
const BATCH = 150

/**
 * A name as the server gives it → the one shown. The server gives a string (the name) or { name, en } (en: the English
 * name, when there is one). The English panel shows the English name when there is one, otherwise the name. null when
 * there is none.
 */
function shown(entry: unknown): string | null {
  if (typeof entry === 'string') return entry || null
  if (entry === null || typeof entry !== 'object') return null
  const { name, en } = entry as { name?: unknown; en?: unknown }
  if (currentLanguage() === 'eng' && typeof en === 'string' && en) return en
  return typeof name === 'string' && name ? name : null
}

/** "id/meta" → the name; null when the server has none. */
const known = new Map<string, string | null>()
const wanted = new Set<string>()
let timer: ReturnType<typeof setTimeout> | undefined

/** Bumped each time a batch brings names. Shared: it only counts, and goes on counting when another bot is shown. */
const namesStore = createStore(0, 'shared')

// Another bot is shown: its brain is asked anew (the one before may not have answered, which reads as "no name")
aboutBot(() => {
  clearTimeout(timer)
  timer = undefined
  known.clear()
  wanted.clear()
  namesStore.set((n) => n + 1)
})

async function ask(): Promise<void> {
  timer = undefined
  const batch = [...wanted].slice(0, BATCH)
  for (const key of batch) wanted.delete(key)
  if (batch.length === 0) return
  let names: Record<string, unknown> = {}
  try {
    names = (await api<{ names?: Record<string, unknown> }>('GET', `/items/names?q=${encodeURIComponent(batch.join(','))}`)).names ?? {}
  } catch {
    /* this brain cannot look names up, or could not be reached just now: take them as unknown */
  }
  let found = false
  for (const key of batch) {
    const name = shown(names[key])
    known.set(key, name)
    if (name) found = true
  }
  if (found) namesStore.set((n) => n + 1)
  if (wanted.size > 0) timer = setTimeout(() => void ask(), 50)
}

/** An item's name; undefined while it is not known (it is then asked for) or when the server has none. */
export function itemName(id: string, meta = 0): string | undefined {
  const key = `${id}/${meta}`
  const name = known.get(key)
  if (name === undefined && !wanted.has(key)) {
    wanted.add(key)
    if (timer === undefined) timer = setTimeout(() => void ask(), 120)
  }
  return name ?? undefined
}

/**
 * In a component that shows item names (through itemName(), describeArgs(…, itemName)): it re-renders when names
 * arrive. Returns a version that changes then, for a memo's dependencies.
 */
export const useItemNames = (): number => namesStore.use()

/** The same version, outside components. */
export const namesVersion = (): number => namesStore.get()

/** Calls back each time names arrive; returns how to stop. */
export const onNames = (listener: () => void): (() => void) => namesStore.subscribe(listener)
