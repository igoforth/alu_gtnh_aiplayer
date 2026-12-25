// The activity log as the browser holds it: live entries (SSE /api/events) appended after, older pages (/api/log?before=)
// put before. The same id again is an update in place (a model call finished, a program run's summary changed).
// How entries become the timeline is logmodel.ts; this only fetches, keeps and says when it changed.

import { api } from './api'
import { authLost } from './api'
import { apiUrl } from './bot'
import { type LogEntry, type Timeline, buildTimeline } from './logmodel'
import { aboutBot, createStore } from './store'

export type { LogEntry } from './logmodel'

/** At most this many entries stay in the browser; beyond that the oldest go (scrolling up brings them back). */
const MAX_ENTRIES = 6000
const PAGE = 300

export interface LogState {
  /** connecting; live (updating); retrying (dropped, reconnecting); off. */
  stream: 'connecting' | 'live' | 'retrying' | 'off'
  /** Whether there is more before (undefined until the first page up). */
  more: boolean | undefined
  /** Whether the brain pages back (old brains do not). */
  canPage: boolean | undefined
  loadingOlder: boolean
  /** Why the last page up failed. */
  olderError: string | null
  /** Bumped whenever the entries change: components that draw them watch it. */
  seq: number
}

const EMPTY: LogState = { stream: 'off', more: undefined, canPage: undefined, loadingOlder: false, olderError: null, seq: 0 }
/** Shared: another bot's log takes its place below, in step with the stream. */
export const logStore = createStore<LogState>(EMPTY, 'shared')
const update = (patch: Partial<LogState>) => logStore.set((s) => ({ ...s, ...patch }))

/** The log's state in a component; it re-renders when entries arrive or the stream's state changes. */
export const useLog = (): LogState => logStore.use()

const byId = new Map<number, LogEntry>()
let sorted: LogEntry[] = []
let dirty = false
let seq = 0
let stream: EventSource | null = null
let retryTimer: ReturnType<typeof setTimeout> | undefined
let notifyQueued = false

function notify(): void {
  if (notifyQueued) return
  notifyQueued = true
  requestAnimationFrame(() => {
    notifyQueued = false
    update({ seq })
  })
}

function upsert(entry: unknown): void {
  const e = entry as LogEntry | null
  if (!e || typeof e.id !== 'number' || typeof e.kind !== 'string') return
  // What is built from an entry can tell a newer copy of it (the same id, updated in place) from the one it had
  e._seq = ++seq
  if (!byId.has(e.id)) dirty = true
  else {
    const at = sorted.findIndex((x) => x.id === e.id)
    if (at >= 0) sorted[at] = e
  }
  byId.set(e.id, e)
}

/** The entries in id order (the same array until they change). */
export function entries(): LogEntry[] {
  if (dirty) {
    sorted = [...byId.values()].sort((a, b) => a.id - b.id)
    if (sorted.length > MAX_ENTRIES) {
      for (const e of sorted.splice(0, sorted.length - MAX_ENTRIES)) byId.delete(e.id)
      if (logStore.get().canPage) update({ more: true })
    }
    dirty = false
  }
  return sorted
}

/** Changes every time an entry is added or updated: to tell whether something derived from the entries is stale. */
export const entriesSeq = (): number => seq

let timeline: Timeline = { items: [], turns: new Map() }
let timelineSeq = -1

/** The timeline now (logmodel.ts), rebuilt only when the entries changed. */
export function getTimeline(): Timeline {
  if (timelineSeq !== seq) {
    timeline = buildTimeline(entries())
    timelineSeq = seq
  }
  return timeline
}

/** The timeline in a component; it re-renders when entries arrive or change. */
export function useTimeline(): Timeline {
  useLog()
  return getTimeline()
}

export const entryCount = (): number => byId.size
export const firstId = (): number | undefined => entries()[0]?.id
export const lastId = (): number => {
  const list = entries()
  return list[list.length - 1]?.id ?? 0
}

export function startLog(): void {
  if (stream) return
  update({ stream: 'connecting' })
  const source = new EventSource(apiUrl(`/events?after=${lastId()}`))
  stream = source
  source.onopen = () => {
    const wasBroken = logStore.get().stream === 'retrying'
    update({ stream: 'live' })
    // Reconnected after a drop: entries may have changed in place meanwhile (the step being thought about came back, a
    // program run's summary moved on), and a reconnect only brings new ones, so fetch the latest batch again
    if (wasBroken) void refetchTail()
  }
  source.onmessage = (ev: MessageEvent<string>) => {
    try {
      upsert(JSON.parse(ev.data))
      notify()
    } catch {
      /* ignore bad data */
    }
  }
  source.onerror = () => {
    update({ stream: 'retrying' })
    if (stream && stream.readyState === EventSource.CLOSED) {
      // The browser gave up reconnecting (most likely the session ended or the brain restarted): try again in a while
      stopLog()
      update({ stream: 'retrying' })
      clearTimeout(retryTimer)
      retryTimer = setTimeout(() => {
        api<{ authenticated?: boolean }>('GET', '/session').then(
          (s) => (s.authenticated ? startLog() : authLost.set((n) => n + 1)),
          () => startLog(),
        )
      }, 3000)
    }
  }
}

async function refetchTail(): Promise<void> {
  try {
    const res = await api<{ entries?: LogEntry[] }>('GET', `/log?limit=${PAGE}`)
    for (const e of res.entries ?? []) upsert(e)
    notify()
  } catch {
    /* the next reconnect tries again */
  }
}

export function stopLog(): void {
  clearTimeout(retryTimer)
  if (stream) stream.close()
  stream = null
  update({ stream: 'off' })
}

/** Loads one page further back. Returns how many entries it added. */
export async function loadOlder(): Promise<number> {
  const before = firstId()
  const s = logStore.get()
  if (s.loadingOlder || before === undefined || s.more === false || s.canPage === false) return 0
  update({ loadingOlder: true, olderError: null })
  try {
    const res = await api<{ entries?: LogEntry[]; more?: unknown }>('GET', `/log?before=${before}&limit=${PAGE}`)
    // Old brains ignore `before`: they answer with the newest entries and no `more`
    if (typeof res.more !== 'boolean') {
      update({ canPage: false, more: false })
      return 0
    }
    let added = 0
    for (const e of res.entries ?? []) {
      if (e.id < before && !byId.has(e.id)) {
        upsert(e)
        added++
      }
    }
    update({ canPage: true, more: added === 0 ? false : res.more })
    notify()
    return added
  } catch (e) {
    const err = e as { status?: number; message?: string }
    if (err.status !== 401) update({ olderError: err.message ?? String(e) })
    return 0
  } finally {
    update({ loadingOlder: false })
  }
}

/** Cleared on logout. */
export function clearLog(): void {
  stopLog()
  byId.clear()
  sorted = []
  dirty = false
  seq++
  update({ more: undefined, canPage: undefined, seq })
}

// Another bot is shown: its log, from the start
aboutBot(() => {
  const was = stream !== null || logStore.get().stream === 'retrying'
  clearLog()
  logStore.set({ ...EMPTY, seq })
  if (was) startLog()
})
