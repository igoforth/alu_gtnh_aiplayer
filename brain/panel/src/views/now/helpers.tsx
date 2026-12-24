'use client'

// The "Now" page's helpers block: the parts of its mind the talk line sends off to think. Those thinking (the task,
// which step, how long; they can be stopped) and those recently ended (how each ended, what it handed back). "Show
// steps" opens one's every step: what it wrote, the tools it called (the arguments in words; opened, the arguments and
// result in full), what it handed back. The list is /api/status's helpers (without steps, every second); an opened one
// is /api/helpers/view?id=, asked again each time a thinking one moves a step on.

import { useEffect } from 'react'
import { ActButton, Badge, Since } from '@/components/ui'
import { N_, _, useTranslation } from '@/i18n'
import { api } from '@/lib/api'
import { actions, refresh, usePanel } from '@/lib/data'
import { compact, duration, when } from '@/lib/format'
import { describeArgs } from '@/lib/logmodel'
import { itemName, useItemNames } from '@/lib/names'
import { createStore } from '@/lib/store'
import type { HelperCall, HelperRecord, HelperStep, HelperSummary, HelpersStatus } from './types'

/** How a helper ended: the word for people (a key: show it with t()) and its color. */
const HELPER_ENDS: Record<string, [string, string]> = {
  running: [N_('Thinking'), 'live'],
  done: [N_('Finished thinking'), 'ok'],
  limit: [N_('Reached the step limit'), 'warn'],
  stopped: [N_('Was stopped'), 'warn'],
  failed: [N_('Stopped on an error'), 'bad'],
  context: [N_('Stopped: the context grew too long'), 'bad'],
  budget: [N_("Stopped: today's usage limit was reached"), 'bad'],
  interrupted: [N_('The brain restarted before it finished'), 'warn'],
}

/** An opened one: its record (or why it did not load), and rev, its step count and state when it was asked for. */
interface Opened {
  record?: HelperRecord
  error?: string
  rev: string
}

/** The opened ones by id, kept while moving between pages. */
const openStore = createStore<ReadonlyMap<string, Opened>>(new Map())
/** Loads under way ("id@rev"), so a poll during one does not start another. */
const loading = new Set<string>()

const setOpened = (id: string, opened: Opened): void => openStore.set((m) => new Map(m).set(id, opened))

const firstLine = (text: unknown, max = 80): string => {
  const line = String(text ?? '').split('\n', 1)[0] ?? ''
  return line.length > max ? `${line.slice(0, max)}…` : line
}

const revOf = (summary: HelperSummary): string => `${summary.status}:${summary.steps}:${summary.thinkingSince ?? ''}:${summary.lastTool ?? ''}`

async function load(id: string, rev: string): Promise<void> {
  const key = `${id}@${rev}`
  if (loading.has(key)) return
  loading.add(key)
  try {
    const record = await api<HelperRecord>('GET', `/helpers/view?id=${encodeURIComponent(id)}`)
    if (openStore.get().has(id)) setOpened(id, { record, rev })
  } catch (e) {
    if (openStore.get().has(id)) setOpened(id, { error: e instanceof Error ? e.message : String(e), rev })
  } finally {
    loading.delete(key)
  }
}

function toggle(summary: HelperSummary): void {
  if (openStore.get().has(summary.id)) {
    openStore.set((m) => {
      const next = new Map(m)
      next.delete(summary.id)
      return next
    })
    return
  }
  setOpened(summary.id, { rev: revOf(summary) })
  void load(summary.id, revOf(summary))
}

/** One tool called in a step: folded, one line (the name, the arguments in words, the result's first line); opened, the arguments and result in full. */
function CallRow({ call }: { call: HelperCall }) {
  const { _ } = useTranslation()
  const args = describeArgs(call.input, itemName) ?? call.input
  return (
    <details className="fold helper-call">
      <summary className={`now-tool flex gap-2 items-baseline min-w-0 ${call.isError ? 'is-error' : ''}`}>
        <span className="feed-tool">{call.name}</span>
        <span className="truncate flex-[0_1_auto] min-w-0">{args}</span>
        <span className="truncate flex-[1_1_30%] min-w-0 text-muted text-md in-[.now-tool.is-error]:text-bad in-[.now-tool.pending]:text-warn">
          {call.result === undefined ? _('(not back yet)') : `→ ${firstLine(call.result, 160)}`}
        </span>
      </summary>
      <pre className="code">{_('Arguments: {{args}}', { args: call.input })}</pre>
      {call.result !== undefined ? <pre className={`code${call.isError ? ' bad' : ''}`}>{call.result}</pre> : null}
    </details>
  )
}

function StepBlock({ step }: { step: HelperStep }) {
  const { _ } = useTranslation()
  const bits: string[] = []
  if (typeof step.ms === 'number') bits.push(duration(step.ms))
  if (typeof step.inputTokens === 'number')
    bits.push(_('in {{input}} / out {{output}}', { input: compact(step.inputTokens), output: compact(step.outputTokens ?? 0) }))
  return (
    <div className={`helper-step py-1 ${step.error ? 'failed' : ''}`}>
      <div className="step-head">
        <span className="in-[.helper-step.failed]:text-bad text-model font-semibold">{_('Step {{n}}', { n: step.n })}</span>
        {step.final ? (
          <span className="chip warn" title={_('It reached the step limit: this step cannot call tools and writes what it hands back')}>
            {_('Last step')}
          </span>
        ) : null}
        {typeof step.ms !== 'number' && !step.error ? <span className="thinking text-model">{_('Thinking…')}</span> : null}
        {bits.map((b) => (
          <span key={b} className="muted">
            {b}
          </span>
        ))}
        {step.error ? <span className="bad">{step.error}</span> : null}
      </div>
      {step.text ? (
        <div className="model-text flex gap-2 items-baseline text-md text-[#cdc6f3] py-0.5 wrap-anywhere whitespace-pre-wrap">
          <span className="label">{_('It wrote')}</span>
          <span>{step.text}</span>
        </div>
      ) : null}
      {(step.calls ?? []).map((call, n) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a step's calls are fixed once made, in their order
        <CallRow key={n} call={call} />
      ))}
    </div>
  )
}

/** The opened one: the task in full, every step, what it handed back. */
function ProcessBox({ summary }: { summary: HelperSummary }) {
  const { _ } = useTranslation()
  const got = openStore.use().get(summary.id)
  if (!got?.record && !got?.error) return <div className="helper-process muted">{_('Loading…')}</div>
  if (got.error) return <div className="helper-process bad">{_('Could not load it: {{error}}', { error: got.error })}</div>
  const r = got.record
  if (!r) return null
  return (
    <div className="helper-process">
      <div className="now-row">
        <span className="now-key">{_('Task')}</span>
        <div className="now-val whitespace-pre-wrap wrap-anywhere">{r.task}</div>
      </div>
      {r.model ? (
        <div className="now-row">
          <span className="now-key">{_('Model')}</span>
          <span className="now-val muted">{r.model}</span>
        </div>
      ) : null}
      {r.transcript.length === 0 ? (
        <p className="muted">{r.status === 'running' ? _('It has not finished its first step yet.') : _('It did not complete a single step.')}</p>
      ) : (
        r.transcript.map((step) => <StepBlock key={step.n} step={step} />)
      )}
      {r.note ? (
        <div className="now-row">
          <span className="now-key">{_('How it ended')}</span>
          <span className="now-val">{r.note}</span>
        </div>
      ) : null}
      {r.status !== 'running' ? (
        <div className="helper-final mt-2 py-2 px-2.5 rounded-md bg-raised">
          <div className="now-key">{_('Handed back to the talk line')}</div>
          {r.final ? <div className="whitespace-pre-wrap wrap-anywhere">{r.final}</div> : <p className="muted">{_('It left no message.')}</p>}
        </div>
      ) : null}
      <p className="hint">{_('Every step is also on the Chat page (marked "Helper {{id}}").', { id: r.id })}</p>
    </div>
  )
}

function ShowSteps({ summary, opened }: { summary: HelperSummary; opened: boolean }) {
  const { _ } = useTranslation()
  return (
    <button type="button" className="small" aria-expanded={opened} onClick={() => toggle(summary)}>
      {opened ? _('Hide') : _('Show steps')}
    </button>
  )
}

function RunningRow({ r, opened }: { r: HelperSummary; opened: boolean }) {
  const { _ } = useTranslation()
  const doing =
    r.thinkingSince !== undefined
      ? _('Thinking about step {{n}}', { n: r.steps + 1 })
      : r.steps === 0
        ? _('Just sent out')
        : r.steps === 1
          ? r.lastTool
            ? _('Finished 1 step, checking ({{tool}})', { tool: r.lastTool })
            : _('Finished 1 step, checking')
          : r.lastTool
            ? _('Finished {{n}} steps, checking ({{tool}})', { n: r.steps, tool: r.lastTool })
            : _('Finished {{n}} steps, checking', { n: r.steps })
  return (
    <li className="helper-row">
      <div className="helper-line flex items-baseline gap-2 min-w-0">
        <span className="mono flex-none text-model">{r.id}</span>
        <span className="helper-what truncate flex-auto min-w-0" title={r.task}>
          {firstLine(r.task)}
        </span>
        <ShowSteps summary={r} opened={opened} />
        <ActButton
          className="small danger"
          title={_('Stop it: what it has worked out so far is still handed back to the talk line, noting that you stopped it')}
          run={() => actions.stopHelper(r.id)}
          ok={_('Told {{id}} to stop', { id: r.id })}
          after={() => void refresh()}
        >
          {_('Stop')}
        </ActButton>
      </div>
      <div className="helper-sub flex items-baseline gap-x-3 gap-y-1 min-w-0 mt-0.5 ml-[calc(2ch_+_8px)] text-md">
        <Since since={r.startedAt} label={_('{{doing}} · for', { doing })} className="state think" />
        <span className="muted">{r.maxSteps === 1 ? _('At most 1 step') : _('At most {{n}} steps', { n: r.maxSteps })}</span>
      </div>
      {opened ? <ProcessBox summary={r} /> : null}
    </li>
  )
}

function EndedRow({ r, opened }: { r: HelperSummary; opened: boolean }) {
  const { _, t } = useTranslation()
  const end = Object.hasOwn(HELPER_ENDS, r.status) ? HELPER_ENDS[r.status] : undefined
  const spent = r.endedAt !== undefined ? duration(Math.max(0, r.endedAt - r.startedAt)) : ''
  return (
    <li className="helper-row">
      <div className="helper-line flex items-baseline gap-2 min-w-0">
        <span className="mono flex-none text-model">{r.id}</span>
        <Badge text={end ? t(end[0]) : r.status} tone={end?.[1] ?? ''} />
        <span className="helper-what truncate flex-auto min-w-0" title={r.task}>
          {firstLine(r.task)}
        </span>
        <ShowSteps summary={r} opened={opened} />
      </div>
      <div className="helper-sub flex items-baseline gap-x-3 gap-y-1 min-w-0 mt-0.5 ml-[calc(2ch_+_8px)] text-md">
        <span className="truncate flex-auto min-w-0 text-muted" title={r.final ?? ''}>
          {r.final ? `→ ${firstLine(r.final, 120)}` : _('(left no message)')}
        </span>
        <span className="muted">
          {[r.steps === 1 ? _('1 step') : _('{{n}} steps', { n: r.steps }), spent, r.endedAt ? when(r.endedAt) : ''].filter(Boolean).join(' · ')}
        </span>
      </div>
      {opened ? <ProcessBox summary={r} /> : null}
    </li>
  )
}

/** The model helpers use: the owner's own pick, or "the same as the talk line". */
function modelText(helpers: HelpersStatus): string {
  const m = helpers.model
  if (!m) return _('No model available yet')
  return m.own ? `${m.provider} / ${m.model}` : _('Same as the talk line ({{provider}} / {{model}})', { provider: m.provider, model: m.model })
}

/** The block. Nothing on brains without helpers (no `helpers` in /api/status). */
export function Helpers() {
  const { _ } = useTranslation()
  const helpers = usePanel().status?.helpers as HelpersStatus | null | undefined
  const opened = openStore.use()
  // Step arguments name items: show them once their names arrive
  useItemNames()
  useEffect(() => {
    const now = openStore.get()
    // An opened one that is thinking moved a step on: ask for its steps again
    for (const r of helpers?.running ?? []) {
      const got = now.get(r.id)
      if (got?.record && got.rev !== revOf(r)) {
        setOpened(r.id, { ...got, rev: revOf(r) })
        void load(r.id, revOf(r))
      }
    }
    // One that just ended: its steps are final now, ask once more
    for (const r of helpers?.recent ?? []) {
      const got = now.get(r.id)
      if (got?.record && got.record.status === 'running') {
        setOpened(r.id, { ...got, rev: revOf(r) })
        void load(r.id, revOf(r))
      }
    }
  }, [helpers])
  if (!helpers) return null
  const running = helpers.running ?? []
  const recent = helpers.recent ?? []
  return (
    <div className="card now-card py-3 px-4 helpers-card">
      <div className="now-card-head">
        <span className="tag model">{_('Helper')}</span>
        <strong>{running.length > 0 ? _('{{n}} thinking', { n: running.length }) : _('None thinking')}</strong>
        <span className="muted">{_('Up to {{max}} at once · up to {{steps}} steps each', { max: helpers.max, steps: helpers.maxSteps })}</span>
        <span className="flex-1" />
        <a className="muted text-sm" href="#settings/models" title={_('Change it under "Settings → Models"')}>
          {_('Model: {{model}}', { model: modelText(helpers) })}
        </a>
      </div>
      {running.length > 0 ? (
        <ul className="plain helper-list">
          {running.map((r) => (
            <RunningRow key={r.id} r={r} opened={opened.has(r.id)} />
          ))}
        </ul>
      ) : null}
      {recent.length > 0 ? (
        <>
          <h4>{_('Recently ended')}</h4>
          <ul className="plain helper-list">
            {recent.map((r) => (
              <EndedRow key={r.id} r={r} opened={opened.has(r.id)} />
            ))}
          </ul>
        </>
      ) : running.length === 0 ? (
        <p className="muted">
          {_(
            'The talk line has not sent out a helper yet. When it needs to look into something that takes many steps, or to design a building, it can send part of its mind off to think; what the helper hands back wakes it up.',
          )}
        </p>
      ) : null}
    </div>
  )
}
