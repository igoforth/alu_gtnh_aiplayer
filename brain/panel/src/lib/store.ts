// A value that components watch: set() replaces it and re-renders whoever reads it with use().
// The panel's live data (data.ts), the log (logstore.ts), the toast and the session are each one of these.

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

export function createStore<T>(initial: T): Store<T> {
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
  return {
    get,
    set,
    patch: (change) => set((v) => ({ ...v, ...change })),
    subscribe,
    use: () => useSyncExternalStore(subscribe, get, get),
  }
}
