'use client'

// The work side of the timeline below a step: a tool call (one readable line collapsed, its full arguments and result
// expanded, the pictures it returned), and a run of a program it wrote (one summary block, updated while it runs;
// expand it to read each step).

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ActButton, Since } from '@/components/ui'
import { type Scene, Viewer3D } from '@/components/viewer3d'
import { N_, _, useTranslation } from '@/i18n'
import { apiUrl } from '@/lib/bot'
import { api } from '@/lib/api'
import { actions } from '@/lib/data'
import { duration } from '@/lib/format'
import { type RunItem, type RunState, type ToolCall, toolHistogram } from '@/lib/logmodel'
import { createStore } from '@/lib/store'
import { ArgsText, Fold, Time, useDetails } from './bits'
import { type RunRecord, type RunRecords, type ViewContext, logViewer, recordsOf, routineRunning } from './state'

const RUN_STATES: Readonly<Record<string, string>> = {
  running: N_('Still running'),
  done: N_('Finished'),
  failed: N_('Stopped on an error'),
  stopped: N_('Stopped'),
  limit: N_('Stopped at the limit'),
}
const RUN_TONES: Readonly<Record<string, string>> = { running: 'running', done: 'ok', failed: 'bad', stopped: 'warn', limit: 'warn' }
/** The ticking "Running for 12 s": the words before the duration. */
const RUNNING_FOR = N_('Running for')

/** A table's own entry (never one every object has, like "constructor"). */
export const pick = <T,>(table: Readonly<Record<string, T>>, key: string | undefined): T | undefined =>
  key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

// ── A tool call ──

function prettyArgs(tool: ToolCall): string {
  const raw = tool.argsDetail ?? tool.args ?? ''
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}

/** The pictures show without unfolding anything: they are what it looked at. */
export function Tool({ tool, ctx }: { tool: ToolCall; ctx: ViewContext }) {
  const { _ } = useTranslation()
  const { open, onToggle } = useDetails(`tool:${tool.key}`)
  const tone = tool.pending ? 'pending' : tool.isError ? 'bad' : 'ok'
  return (
    <>
      <details className={`tool ${tone}`} open={open} onToggle={onToggle}>
        <summary>
          <span
            className={`size-1.5 rounded-[50%] flex-none self-center bg-[#3c6a48] [&.bad]:bg-bad [&.pending]:bg-warn [&.pending]:[animation:pulse_1.2s_ease-in-out_infinite] ${tone}`}
            title={tool.pending ? _('Not back yet') : tool.isError ? _('Returned an error') : _('Succeeded')}
          />
          <span className="tool-name">{tool.name}</span>
          {tool.args !== undefined ? <ArgsText raw={tool.argsDetail ?? tool.args} fallback={tool.args} /> : null}
          <span className={`tool-result truncate flex-1 min-w-[5em] text-muted text-md [&.bad]:text-bad ${tool.isError ? 'bad' : ''}`}>
            {tool.pending ? '…' : `→ ${tool.result ?? ''}`}
          </span>
          {typeof tool.ms === 'number' && !tool.pending ? <span className="ms text-[11px] text-faint flex-none tabular-nums">{duration(tool.ms)}</span> : null}
        </summary>
        <div className="tool-body pb-1.5 pl-3.5">
          {open && tool.args !== undefined ? (
            <>
              <div className="label">{_('Arguments')}</div>
              <pre className="code">{prettyArgs(tool)}</pre>
            </>
          ) : null}
          {open && !tool.pending ? (
            <>
              <div className="label">{tool.isError ? _('Result (error)') : _('Result')}</div>
              <pre className={`code${tool.isError ? ' bad' : ''}`}>{tool.resultDetail ?? tool.result ?? ''}</pre>
            </>
          ) : null}
        </div>
      </details>
      {tool.pictures.length > 0 ? (
        <div className="tool-pictures pl-3.5">
          {tool.pictures.map((id) => (
            <Picture key={id} id={id} hasScene={tool.scenes.includes(id)} />
          ))}
        </div>
      ) : null}
      {tool.run ? <Run item={tool.run} nested ctx={ctx} /> : null}
    </>
  )
}

function Picture({ id, hasScene }: { id: string; hasScene: boolean }) {
  const { _ } = useTranslation()
  const [gone, setGone] = useState(false)
  const src = apiUrl(`/pictures/file?id=${encodeURIComponent(id)}`)
  return (
    <div className="log-picture-box">
      {gone ? (
        <span className="muted">{_('(this picture has been cleaned up)')}</span>
      ) : (
        <a href={src} target="_blank" rel="noopener" title={_('Open the full-size picture')}>
          <img
            className="log-picture block max-w-[min(100%,360px)] max-h-65 mt-1 border border-line rounded-md"
            src={src}
            alt={_('Picture from the tool result')}
            loading="lazy"
            onError={() => setGone(true)}
          />
        </a>
      )}
      {/* A sketch keeps the blocks it was drawn from: it can open as a 3D preview to drag around */}
      {hasScene ? <PictureViewer id={id} /> : null}
    </div>
  )
}

/** Only one 3D preview is open in the log at a time: opening another closes the one that was open. */
function PictureViewer({ id }: { id: string }) {
  const { _ } = useTranslation()
  const open = logViewer.use()
  const mine = open?.id === id ? open : null
  return (
    <>
      <div className="row">
        <ActButton
          className="small"
          run={() => {
            const wasOpen = logViewer.get()?.id === id
            logViewer.set(null)
            return wasOpen ? undefined : api<Scene>('GET', `/pictures/model?id=${encodeURIComponent(id)}`)
          }}
          after={(scene) => {
            if (scene) logViewer.set({ id, scene })
          }}
        >
          {mine ? _('Close 3D preview') : _('3D preview')}
        </ActButton>
      </div>
      {mine ? <Viewer3D scene={mine.scene} className="log-viewer max-w-190" /> : <div className="log-viewer max-w-190" />}
    </>
  )
}

// ── A run of a program it wrote ──

const RECORDS_PAGE = 200

interface RecordsPage {
  records?: RunRecord[]
  next: number
  total: number
}

/** Bumped whenever a page of some run's records arrives: the open lists draw again. */
const recordsVersion = createStore(0)

const fetchPage = (query: string, from: number, limit: number): Promise<RecordsPage> =>
  api<RecordsPage>('GET', `/runs/records?${query}&after=${from}&limit=${limit}`)

async function guarded(data: RunRecords, fn: () => Promise<void>): Promise<void> {
  data.error = null
  data.busy = true
  try {
    await fn()
  } catch (e) {
    data.error = (e as { status?: number }).status === 404 ? _('The records of this run are gone (only the last 300 runs are kept)') : errorText(e)
  } finally {
    data.busy = false
    recordsVersion.set((n) => n + 1)
  }
}

/** The last page first (the latest steps); more than one page: the earlier ones on request. */
const firstPage = (query: string, data: RunRecords): Promise<void> =>
  guarded(data, async () => {
    let res = await fetchPage(query, 0, RECORDS_PAGE)
    let from = 0
    if (res.total > res.next) {
      from = Math.max(0, res.total - RECORDS_PAGE)
      res = await fetchPage(query, from, RECORDS_PAGE)
    }
    Object.assign(data, { from, next: res.next, total: res.total, rows: res.records ?? [], stick: true })
  })

const earlierPage = (query: string, data: RunRecords): Promise<void> =>
  guarded(data, async () => {
    const from = Math.max(0, data.from - RECORDS_PAGE)
    const res = await fetchPage(query, from, data.from - from)
    data.rows.unshift(...(res.records ?? []))
    data.from = from
  })

/** What was added since; the list follows along when it was scrolled to its end. */
const followPage = (query: string, data: RunRecords, atEnd: () => boolean): Promise<void> => {
  if (data.busy) return Promise.resolve()
  return guarded(data, async () => {
    const res = await fetchPage(query, data.next, RECORDS_PAGE)
    data.stick = atEnd()
    data.rows.push(...(res.records ?? []))
    data.next = res.next
    data.total = res.total
  })
}

function RecordRow({ rec }: { rec: RunRecord }) {
  const { _, t } = useTranslation()
  const [open, setOpen] = useState(false)
  if (rec.t === 'call') {
    const input = typeof rec.input === 'string' ? rec.input : JSON.stringify(rec.input ?? {})
    const full = String(rec.text ?? '')
    const first = full.split('\n', 1)[0]
    let pretty = input
    if (open) {
      try {
        pretty = JSON.stringify(typeof rec.input === 'string' ? JSON.parse(rec.input) : rec.input, null, 2)
      } catch {
        /* as it is */
      }
    }
    return (
      <details className={`tool ${rec.ok ? 'ok' : 'bad'}`} open={open} onToggle={(ev) => setOpen(ev.currentTarget.open)}>
        <summary>
          <span
            className={`size-1.5 rounded-[50%] flex-none self-center bg-[#3c6a48] [&.bad]:bg-bad [&.pending]:bg-warn [&.pending]:[animation:pulse_1.2s_ease-in-out_infinite] ${rec.ok ? 'ok' : 'bad'}`}
          />
          <span className="ms text-[11px] text-faint flex-none tabular-nums">{`#${rec.n}`}</span>
          <span className="tool-name">{rec.tool}</span>
          <ArgsText raw={input} fallback={input} />
          <span className={`tool-result truncate flex-1 min-w-[5em] text-muted text-md [&.bad]:text-bad${rec.ok ? '' : ' bad'}`}>{`→ ${first}`}</span>
          <span className="ms text-[11px] text-faint flex-none tabular-nums">{duration(rec.ms)}</span>
        </summary>
        {open ? (
          <div className="tool-body pb-1.5 pl-3.5">
            <div className="label">{_('Arguments')}</div>
            <pre className="code">{pretty}</pre>
            <div className="label">{rec.task ? _('Result (task {{task}})', { task: rec.task }) : _('Result')}</div>
            <pre className={`code${rec.ok ? '' : ' bad'}`}>{full}</pre>
          </div>
        ) : null}
      </details>
    )
  }
  if (rec.t === 'log') {
    return (
      <div className="run-log flex gap-2 items-baseline text-sm text-muted py-0.25">
        <span className="chip">log</span>
        <span>{rec.text}</span>
      </div>
    )
  }
  // The routine waited by itself (wait, setTimeout); one not allowed to wait, or stopped while waiting, says why
  if (rec.t === 'wait') {
    return (
      <div className="run-log flex gap-2 items-baseline text-sm text-muted py-0.25">
        <span className="chip">{_('Wait')}</span>
        <span>
          {rec.ok
            ? _('Waited {{seconds}} s', { seconds: Math.round((Number(rec.ms) || 0) / 100) / 10 })
            : _('Did not wait: {{reason}}', { reason: rec.text ?? '' })}
        </span>
      </div>
    )
  }
  if (rec.t === 'end') {
    const state = pick(RUN_STATES, rec.status)
    const end = { status: state ? t(state) : String(rec.status ?? ''), ending: String(rec.ending ?? ''), value: String(rec.value) }
    return (
      <div className="run-log flex gap-2 items-baseline text-sm text-muted py-0.25">
        <span className="chip">{_('End')}</span>
        <span>{rec.value !== undefined ? _('{{status}}: {{ending}}; returned {{value}}', end) : _('{{status}}: {{ending}}', end)}</span>
      </div>
    )
  }
  return null
}

/**
 * New logs keep a run's steps in the brain (/api/runs/records): fetched when unfolded, the last page first, earlier
 * ones on request; while it runs, what was added is read every two seconds.
 */
function RemoteCalls({ run }: { run: RunState }) {
  const { _ } = useTranslation()
  recordsVersion.use()
  const box = useRef<HTMLDivElement>(null)
  const id = run.file ?? run.id
  const query = run.file !== undefined ? `file=${encodeURIComponent(run.file)}` : `id=${encodeURIComponent(run.id)}`
  const running = run.status === 'running'
  const data = recordsOf(id)

  useEffect(() => {
    const data = recordsOf(id)
    const atEnd = () => {
      const el = box.current
      return el !== null && el.scrollHeight - el.scrollTop - el.clientHeight < 40
    }
    if (data.total === undefined) void firstPage(query, data)
    else if (running || data.next < data.total) void followPage(query, data, atEnd)
    if (!running) return
    const timer = setInterval(() => {
      if (data.total !== undefined && !data.error) void followPage(query, data, atEnd)
    }, 2000)
    return () => clearInterval(timer)
  }, [id, query, running])

  // After a page came: down to the latest when it was asked for
  useLayoutEffect(() => {
    const el = box.current
    if (el && data.stick) el.scrollTop = el.scrollHeight
    data.stick = false
  })

  const rows = []
  for (let i = 0; i < data.rows.length; i++) {
    const rec = data.rows[i]
    // A record's place in the run is its key: the list only grows at either end
    if (rec) rows.push(<RecordRow key={data.from + i} rec={rec} />)
  }
  return (
    <>
      <div className="row">
        {data.from > 0 ? (
          <ActButton className="small quiet" run={() => earlierPage(query, data)}>
            {data.from === 1
              ? _('1 earlier row; show it')
              : _('{{left}} earlier rows; show {{more}} more', { left: data.from, more: Math.min(data.from, RECORDS_PAGE) })}
          </ActButton>
        ) : null}
      </div>
      <div className="run-calls max-h-105 overflow-y-auto pr-1.5" ref={box}>
        {rows}
      </div>
      <div className="row">
        {data.error ? (
          <>
            <span className="bad">{_('Could not get the details: {{error}}', { error: data.error })}</span>
            <ActButton className="small" run={() => firstPage(query, data)}>
              {_('Try again')}
            </ActButton>
          </>
        ) : data.total === undefined ? (
          <span className="muted">{_('Loading…')}</span>
        ) : data.rows.length === 0 ? (
          <span className="muted">{_('No records.')}</span>
        ) : null}
      </div>
    </>
  )
}

/** Old logs have every step in the log: the last 60 are drawn, earlier ones on request. */
function LocalCalls({ calls, ctx }: { calls: ToolCall[]; ctx: ViewContext }) {
  const { _ } = useTranslation()
  const [shown, setShown] = useState(60)
  const from = Math.max(0, calls.length - shown)
  return (
    <div className="run-calls max-h-105 overflow-y-auto pr-1.5">
      {from > 0 ? (
        <button type="button" className="small quiet" onClick={() => setShown((n) => n + 200)}>
          {from === 1 ? _('1 earlier step; show it') : _('{{left}} earlier steps; show {{more}} more', { left: from, more: Math.min(from, 200) })}
        </button>
      ) : null}
      {calls.slice(from).map((tool) => (
        <Tool key={tool.key} tool={tool} ctx={ctx} />
      ))}
    </div>
  )
}

function runBits(run: RunState, routine: boolean): string {
  const bits = [run.calls === 1 ? _('1 call') : _('{{n}} calls', { n: run.calls })]
  if (routine) bits.push(run.tasks === 1 ? _('started 1 task') : _('started {{n}} tasks', { n: run.tasks }))
  // What the routine waited itself (wait, setTimeout): how many times, how long in all
  const waits = run.waits ?? 0
  const seconds = Math.round((Number(run.waitedMs) || 0) / 100) / 10
  if (waits > 0) bits.push(waits === 1 ? _('waited once, {{seconds}} s', { seconds }) : _('waited {{n}} times, {{seconds}} s in all', { n: waits, seconds }))
  bits.push(run.errors > 0 ? (run.errors === 1 ? _('1 failed') : _('{{n}} failed', { n: run.errors })) : _('no errors'))
  return bits.join(' · ')
}

/** The step it is waiting on, "withdraw_items {…}": the tool's name, and its arguments read as a sentence. */
function RunWaiting({ waiting }: { waiting: string }) {
  const { _ } = useTranslation()
  const at = waiting.indexOf(' ')
  const raw = at > 0 ? waiting.slice(at + 1) : ''
  return (
    <div className="run-wait flex gap-2 items-baseline text-xs mt-0.75 overflow-hidden">
      <span className="label">{_('Waiting for')}</span>
      <span className="tool-name">{at > 0 ? waiting.slice(0, at) : waiting}</span>
      <ArgsText raw={raw} fallback={raw} />
    </div>
  )
}

export function Run({ item, nested = false, ctx }: { item: RunItem; nested?: boolean; ctx: ViewContext }) {
  const { _, t } = useTranslation()
  const run = item.run
  const key = `run:${item.key}`
  const failed = useDetails(`${key}:failed`)
  const calls = useDetails(`${key}:calls`)
  const routine = run.kind !== 'program'
  const current = routineRunning(ctx, run.id, run.file)
  // Old logs guess "running" from the entries: when the status says no such routine runs, it has no end record
  const running = run.status === 'running' && (!item.legacy || current)
  const status = run.status === 'running' && !running ? 'unknown' : run.status
  const tone = `chip ${pick(RUN_TONES, status) ?? ''}`
  const span = run.endedAt !== undefined ? duration(run.endedAt - run.startedAt) : undefined
  const state = pick(RUN_STATES, run.status)
  return (
    <div className={`run ${status}${nested ? ' nested' : ''}`}>
      <div className="run-head flex flex-wrap gap-x-2 gap-y-1 items-baseline">
        <span className={`tag ${routine ? 'routine' : 'program'}`}>{routine ? _('Routine') : _('Program')}</span>
        <span className="run-name flex-1 min-w-[8em] font-[550] wrap-anywhere">
          {routine ? <span className="mono">{`${run.id} `}</span> : null}
          {run.name || (routine ? _('(no name)') : _('Tools called in run_program'))}
        </span>
        <span className="turn-meta">
          {nested ? null : <Time ms={run.startedAt} />}
          {running ? (
            <Since className={tone} since={run.startedAt} label={t(RUNNING_FOR)} />
          ) : (
            <span className={tone}>{status === 'unknown' ? _('No end record') : `${state ? t(state) : run.status}${span ? ` · ${span}` : ''}`}</span>
          )}
          <span className="stats text-muted text-xs">{runBits(run, routine)}</span>
          {running && current ? (
            <ActButton className="small danger" run={actions.stopRoutine} ok={_('Routine stopped')}>
              {_('Stop this routine')}
            </ActButton>
          ) : null}
        </span>
      </div>
      {running && run.waiting ? <RunWaiting waiting={run.waiting} /> : null}
      {item.ending && !nested ? <div className="text-sm mt-0.5 muted">{item.ending}</div> : null}
      {item.legacy && item.calls.length > 0 && routine ? (
        <div className="flex flex-wrap gap-x-1 gap-y-0.75 in-[.run]:mt-1.25 in-[.run]:mb-0.5">
          {toolHistogram(item.calls).map((x) => (
            <span key={x.name} className="tchip">{`${x.name} ×${x.count}`}</span>
          ))}
        </div>
      ) : null}
      {item.summary ? <Fold title={_('Summary shown to the model at the end')} text={item.summary} k={`${key}:summary`} /> : null}
      {item.code ? <Fold title={_('The program it wrote')} text={item.code} k={`${key}:code`} /> : null}
      {item.failed.length > 0 ? (
        <details className="fold" open={failed.open} onToggle={failed.onToggle}>
          <summary className="bad">{item.failed.length === 1 ? _('1 failed step') : _('{{n}} failed steps', { n: item.failed.length })}</summary>
          <div className="run-calls max-h-105 overflow-y-auto pr-1.5">
            {item.failed.map((tool) => (
              <Tool key={tool.key} tool={tool} ctx={ctx} />
            ))}
          </div>
        </details>
      ) : null}
      {item.calls.length > 0 || !item.legacy ? (
        <details className="fold" open={calls.open} onToggle={calls.onToggle}>
          <summary>{run.calls === 1 ? _('Each step (1 call)') : _('Each step ({{n}} calls)', { n: run.calls })}</summary>
          <div>{calls.open ? item.legacy ? <LocalCalls calls={item.calls} ctx={ctx} /> : <RemoteCalls run={run} /> : null}</div>
        </details>
      ) : null}
    </div>
  )
}
