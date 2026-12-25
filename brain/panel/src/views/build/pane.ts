// A sub-tab's list (drafts, schematics, images): loaded every time the tab is shown, and kept while the page is left,
// so coming back shows the last one until the fresh one arrives (the old panel kept it in its DOM).

import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, api } from '@/lib/api'
import type { ViewerState } from './viewer'
import { aboutBot } from '@/lib/store'

export interface PaneProps {
  /** This sub-tab is the one shown. */
  active: boolean
  /** Changes on every arrival at the page or one of its sub-tabs (the address's sub-page). */
  visit: unknown
  viewer: ViewerState
}

const kept = new Map<string, unknown>()
aboutBot(() => kept.clear())

export interface PaneList<T> {
  /** The answer last loaded or set. */
  data: T | undefined
  /** Why the last load failed: the tab shows this instead of the list until a load succeeds. */
  failed: Error | undefined
  /** Bumped every time the list is set: what was shown for an older list (a failed View, a thumbnail) goes. */
  seq: number
  reload: () => void
  /** Shows the list an action answered with (after a delete or an upload). */
  set: (data: T) => void
}

interface PaneState<T> {
  data: T | undefined
  failed: Error | undefined
  seq: number
}

/** `visit` changes on every arrival at the tab (a new address): each one loads again, as the old page's enter() did. */
export function usePaneList<T>(path: string, active: boolean, visit: unknown): PaneList<T> {
  const [state, setState] = useState<PaneState<T>>(() => ({ data: kept.get(path) as T | undefined, failed: undefined, seq: 0 }))
  // The newest load or set: an older load's answer is dropped
  const latest = useRef(0)

  const set = useCallback(
    (data: T) => {
      latest.current += 1
      kept.set(path, data)
      setState((s) => ({ data, failed: undefined, seq: s.seq + 1 }))
    },
    [path],
  )

  const reload = useCallback(() => {
    const n = ++latest.current
    api<T>('GET', path).then(
      (data) => {
        if (n !== latest.current) return
        kept.set(path, data)
        setState((s) => ({ data, failed: undefined, seq: s.seq + 1 }))
      },
      (e: unknown) => {
        // A 401 shows the login; the page stays as it was under it
        if (n !== latest.current || (e instanceof ApiError && e.status === 401)) return
        setState((s) => ({ ...s, failed: e instanceof Error ? e : new Error(String(e)) }))
      },
    )
  }, [path])

  // biome-ignore lint/correctness/useExhaustiveDependencies: visit is the trigger: every arrival at the tab loads again
  useEffect(() => {
    if (active) reload()
  }, [active, visit, reload])

  return { ...state, reload, set }
}
