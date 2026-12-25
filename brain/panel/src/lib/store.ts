// A value that components watch: set() replaces it and re-renders whoever reads it with use().
// The panel's live data (data.ts), the log (logstore.ts), the toast and the session are each one of these.
//
// What the panel holds is about the bot it shows, unless said otherwise: when it shows another bot of the squad
// (lib/bot.ts) every store goes back to the value it began with, and whatever else a module keeps about the bot is
// forgotten by the function it gave to aboutBot(). A store made with `shared` is about the panel or the whole squad,
// and stays.

import { useSyncExternalStore } from 'react'

export interface Store<T> {
  get(): T
  set(next: T | ((prev: T) => T)): void
  /** set() for a value that is an object: changes some of its fields. */
  patch(change: Partial<T>): void
  subscribe(listener: () => void): () => void
  /** The current value in a component; it re-renders when set() changes it. */
  use(): T
}

const forgetters = new Set<() => void>()

/** Registers how a module forgets what it keeps about the bot shown, besides its stores. */
export function aboutBot(forget: () => void): void {
  forgetters.add(forget)
}

/** Forgets everything held about the bot shown. */
export function forgetBot(): void {
  for (const forget of [...forgetters]) {
    try {
      forget()
    } catch (e) {
      console.error(e)
    }
  }
}

export function createStore<T>(initial: T, kind?: 'shared'): Store<T> {
  let value = initial
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }
  const get = () => value
  const set: Store<T>['set'] = (next) => {
    const updated = typeof next === 'function' ? (next as (prev: T) => T)(value) : next
    if (Object.is(updated, value)) return
    value = updated
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch (e) {
        console.error(e)
      }
    }
  }
  const store: Store<T> = {
    get,
    set,
    patch: (change) => set((v) => ({ ...v, ...change })),
    subscribe,
    use: () => useSyncExternalStore(subscribe, get, get),
  }
  if (kind !== 'shared') forgetters.add(() => store.set(initial))
  return store
}
