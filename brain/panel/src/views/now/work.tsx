'use client'

// The top of the "Now" page: what it is doing, in one sentence, and each line's details that the status area has no
// room for: the running turn's trigger and time so far, what the last step called, a question's full text, the
// routine's live counts and the step it waits on, the body task's progress and queue. What is seldom looked at (the
// models, the last call, the last routine) is in the fold at the bottom.

import { type ReactNode, useState } from 'react'
import { ActButton, Badge, Kv, LINK, ProgressBar, Since, withLink } from '@/components/ui'
import { WatcherRow } from '@/components/watchers'
import { N_, _, t, useTranslation } from '@/i18n'
import { ModelPicker } from '@/shell/side'
import { type PanelState, actions, agentLabel, bodyAgent, refresh, serverNow, usePanel } from '@/lib/data'
import { clock, compact, duration, num, when } from '@/lib/format'
import { taskName, taskState } from '@/lib/game'
import { CLOSING_HINT, type Step, closingNow, describeArgs } from '@/lib/logmodel'
import { useTimeline } from '@/lib/logstore'
import { itemName, useItemNames } from '@/lib/names'
import { STALE_TASK_MS, modelState, taskProgress, taskStaleMs } from '@/lib/status'
import type { Outage } from '@/lib/types'
import type { HelpersStatus, LastCall, LineHistory, NowAgent, NowOverview, RoutineView, TaskView } from './types'

/** How a routine ended (keys: show them with t()). */
const RUN_STATES: Record<string, string> = {
  running: N_('Still running'),
  done: N_('Finished'),
  failed: N_('Stopped on an error'),
  stopped: N_('Stopped'),
  limit: N_('Stopped at the limit'),
}

/** The kinds of things the work line sends the talk line (keys: show them with t()). */
const REPORT_TYPES: Record<string, string> = {
  report: N_('Report'),
  question: N_('Question'),
  result: N_('Note left when it stopped'),
  progress: N_('Note left midway, still working'),
  trouble: N_('Ran into trouble'),
}

const own = (table: Readonly<Record<string, string>>, key: string | undefined): string | undefined =>
  key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined

export const agentsOf = (s: PanelState): NowAgent[] => (s.status?.agents ?? []) as NowAgent[]

/** How many steps this turn has taken, and of how many when there is a limit. */
const stepsSoFar = (steps: number, max: number | undefined): string =>
  max ? _('{{steps}} / {{max}} steps so far', { steps, max }) : steps === 1 ? _('1 step so far') : _('{{steps}} steps so far', { steps })

/** The model API keeps failing: how many times, when it retries, the last error. */
const outageText = (o: Outage): string =>
  o.failures === 1
    ? _('Failed once; retrying at {{time}}: {{error}}', { time: clock(o.nextRetryAt), error: o.lastError })
    : _('Failed {{failures}} times in a row; retrying at {{time}}: {{error}}', { failures: o.failures, time: clock(o.nextRetryAt), error: o.lastError })

interface Headline {
  tone: string
  text: string
  since?: number | undefined
  sub: string
}

/** The one-sentence state. What matters most first: a fault > a question > thinking > running tools > a routine > the body > idle. */
function headline(s: PanelState): Headline {
  const agents = agentsOf(s)
  if (s.lostAt !== null) {
    return {
      tone: 'bad',
      text: _('Cannot reach the brain process'),
      since: s.lostAt,
      sub: _('It may not be running. Below is the last state seen before the connection dropped; this recovers by itself once it reconnects.'),
    }
  }
  if (agents.length === 0) return { tone: 'idle', text: _('Asking the brain…'), sub: '' }
  const owner = bodyAgent(s.status) as NowAgent | undefined
  const many = agents.length > 1
  for (const a of agents) {
    const m = a.model ?? {}
    if (m.state === 'outage') {
      return {
        tone: 'bad',
        text: many ? _('{{line}}: model API outage', { line: agentLabel(a) }) : _('Model API outage'),
        sub: m.outage ? outageText(m.outage) : '',
      }
    }
  }
  for (const a of agents) {
    // The work line asked something nobody has answered: everything stops here
    if (a.waitingAnswer) {
      return {
        tone: 'warn',
        text: _('{{line}} is waiting for an answer', { line: agentLabel(a) }),
        since: a.waitingAnswer.since,
        sub: _('It asked a question and will not go on until someone answers. The question is below.'),
      }
    }
  }
  for (const a of [...agents].reverse()) {
    const st = modelState(a)
    const text = many ? _('{{line}}: {{state}}', { line: agentLabel(a), state: st.text }) : st.text
    if (a.model?.state === 'thinking') return { tone: st.slow ? 'warn' : 'think', text, since: st.since, sub: st.slow ? (st.hint ?? '') : '' }
    if (a.model?.state === 'tools') return { tone: 'tools', text, sub: '' }
  }
  const r = owner?.routine
  if (r) return { tone: 'routine', text: _('Routine {{id}} is running in the background', { id: r.id }), since: r.startedAt, sub: r.name || '' }
  const task = owner?.body?.task
  if (task) {
    const stale = taskStaleMs(task)
    return {
      tone: stale > STALE_TASK_MS ? 'warn' : 'body',
      text: _('Body: {{task}}', { task: taskName(task.type) }),
      sub:
        stale > STALE_TASK_MS
          ? _('Task progress has not moved for {{duration}}; it may be stuck.', { duration: duration(stale) })
          : _('The model is not thinking: the body finishes the task by itself and wakes it when done.'),
    }
  }
  // Both lines idle and a helper still thinking: it wakes the talk line when it is done
  const thinking = (s.status?.helpers as HelpersStatus | null | undefined)?.running ?? []
  if (thinking.length > 0) {
    return {
      tone: 'think',
      text: thinking.length === 1 ? _('1 helper is thinking') : _('{{n}} helpers are thinking', { n: thinking.length }),
      since: Math.min(...thinking.map((h) => h.startedAt)),
      sub: _('The part of its mind the talk line sends out to look things up and think. What it hands back when done wakes the talk line.'),
    }
  }
  const last = agents
    .map((a) => a.model?.lastCall?.time)
    .filter((time): time is number => typeof time === 'number')
    .sort((x, y) => y - x)[0]
  if (!s.overview?.provider && s.overview) return { tone: 'bad', text: _('No model set up yet'), sub: _('Add one in Settings → Models so it can think.') }
  // The moment between two turns: something is queued, and the next turn starts right away
  const queued = agents.reduce((n, a) => n + (a.pending > 0 ? a.pending : 0), 0)
  if (queued > 0) {
    return {
      tone: 'think',
      text: _('About to start the next turn'),
      sub: queued === 1 ? _('1 thing is queued for it.') : _('{{n}} things are queued for it.', { n: queued }),
    }
  }
  return {
    tone: 'idle',
    text: _('Idle'),
    sub: last ? _('The model was last called at {{time}}.', { time: when(last) }) : _('The model has not been called yet.'),
  }
}

function LastCallText({ lc }: { lc: LastCall | undefined }) {
  const { _ } = useTranslation()
  if (!lc) return _('Not called yet')
  if (lc.ok === false) {
    return <span className="bad">{_('{{time}} failed ({{kind}}): {{error}}', { time: when(lc.time), kind: lc.errorKind ?? '?', error: lc.error ?? '' })}</span>
  }
  const tokens = lc.cacheReadTokens
    ? _('in {{input}} (cached {{cached}}) / out {{output}}', {
        input: compact(lc.inputTokens),
        cached: compact(lc.cacheReadTokens),
        output: compact(lc.outputTokens),
      })
    : _('in {{input}} / out {{output}}', { input: compact(lc.inputTokens), output: compact(lc.outputTokens) })
  return `${when(lc.time)} · ${duration(lc.durationMs)} · ${tokens}`
}

/** The tools a step called, one line each: the name, the arguments in words, the result's first line. */
function ToolLines({ step }: { step: Step }) {
  const { _ } = useTranslation()
  return step.tools.map((tool) => (
    <div key={tool.key} className={`now-tool flex gap-2 items-baseline min-w-0 ${tool.isError ? 'is-error' : ''}${tool.pending ? ' pending' : ''}`}>
      <span className="feed-tool">{tool.name}</span>
      <span className="truncate flex-[0_1_auto] min-w-0">{describeArgs(tool.argsDetail ?? tool.args, itemName) ?? tool.args ?? ''}</span>
      <span className="truncate flex-[1_1_30%] min-w-0 text-muted text-md in-[.now-tool.is-error]:text-bad in-[.now-tool.pending]:text-warn">
        {tool.pending ? _('(not back yet)') : `→ ${tool.result ?? ''}`}
      </span>
    </div>
  ))
}

/** The running turn: what started it, how long it has run, what the last step called, the step now. */
function TurnCard({ agent, many }: { agent: NowAgent; many: boolean }) {
  const { _, t } = useTranslation()
  const timeline = useTimeline()
  const turn = agent.turn
  if (!turn) return null
  const m = agent.model ?? {}
  const st = modelState(agent)
  const seen = timeline.turns.get(turn.id)
  const about = turn.about ?? seen?.trigger
  const steps = (seen?.parts ?? []).flatMap((p) => p.steps)
  const nowStep = steps.find((x) => x.n === m.step)
  const done = steps.filter((x) => x !== nowStep && x.tools.length > 0)
  const prev = done[done.length - 1]
  return (
    <div className="card now-card py-3 px-4">
      <div className="now-card-head">
        <span className={`tag ${agent.agent === 'talk' ? 'talk' : 'model'}`}>{many ? agentLabel(agent) : _('Model')}</span>
        <strong>{_('Turn {{n}}', { n: turn.id })}</strong>
        <span className="muted">{stepsSoFar(turn.steps ?? 0, turn.maxSteps)}</span>
        {closingNow(turn) ? (
          <span className="chip warn" title={t(CLOSING_HINT)}>
            {_('At the limit, wrapping up')}
          </span>
        ) : null}
        {turn.startedAt ? <Since since={turn.startedAt} label={_('This turn has run for')} className="muted" /> : null}
      </div>
      {about ? (
        <div className="now-row">
          <span className="now-key">{_('Trigger')}</span>
          <span className="now-val">{about}</span>
        </div>
      ) : null}
      {prev ? (
        <div className="now-row">
          <span className="now-key">{prev.n !== undefined ? _('Step {{n}}', { n: prev.n }) : _('Previous step')}</span>
          <div className="now-val">
            <ToolLines step={prev} />
          </div>
        </div>
      ) : null}
      <div className="now-row">
        <span className="now-key">{_('Now')}</span>
        <div className="now-val">
          {st.since !== undefined ? (
            <Since since={st.since} label={st.text} className={`state ${st.tone}`} title={st.hint ?? ''} />
          ) : (
            <span className={`state ${st.tone}`} title={st.hint ?? ''}>
              {st.text}
            </span>
          )}
          {m.state === 'tools' && nowStep ? <ToolLines step={nowStep} /> : null}
        </div>
      </div>
      {agent.pending > 0 ? (
        <div className="now-row">
          <span className="now-key">{_('Queue')}</span>
          <span className="now-val">
            {agent.pending === 1
              ? _('1 more thing is waiting for it (it sees it after this step)')
              : _('{{n}} more things are waiting for it (it sees them after this step)', { n: agent.pending })}
          </span>
        </div>
      ) : null}
    </div>
  )
}

/** The work line asked a question nobody has answered yet. */
function WaitingCard({ agent }: { agent: NowAgent }) {
  const { _ } = useTranslation()
  const w = agent.waitingAnswer
  if (!w) return null
  return (
    <div className="card now-card py-3 px-4 waiting-card border-[#6a531d] bg-[#1d190e]" role="status">
      <div className="now-card-head">
        <span className="tag work">{agentLabel(agent)}</span>
        <strong>{_('It is asking')}</strong>
        <Since since={w.since} label={_('waiting for')} className="state warn" />
      </div>
      <p className="waiting-question text-lg leading-[1.5] mt-1 mb-2.5 wrap-anywhere whitespace-pre-wrap">{w.text}</p>
      <div className="row">
        <button
          type="button"
          className="primary"
          onClick={() => {
            location.hash = '#chat'
            setTimeout(() => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus(), 80)
          }}
        >
          {_('Answer it')}
        </button>
        <span className="hint">{_('Reply on the Chat page (or in the input box below); the talk line passes it on.')}</span>
      </div>
    </div>
  )
}

/** "withdraw_items {…}" → the tool's name and its arguments in words. */
function WaitingText({ waiting }: { waiting: string }) {
  const at = waiting.indexOf(' ')
  const tool = at > 0 ? waiting.slice(0, at) : waiting
  const raw = at > 0 ? waiting.slice(at + 1) : ''
  return (
    <>
      <span className="feed-tool">{tool}</span>
      <span className="truncate flex-[0_1_auto] min-w-0">{describeArgs(raw, itemName) ?? raw}</span>
    </>
  )
}

function Counter({ value, label, tone = '' }: { value: string; label: string; tone?: string }) {
  return (
    <div className={`counter flex items-baseline gap-1.5 ${tone}`}>
      <span className="text-[22px] font-bold tabular-nums leading-[1.1] in-[.counter.bad]:text-bad">{value}</span>
      <span className="text-muted text-sm">{label}</span>
    </div>
  )
}

function RoutineCard({ agent }: { agent: NowAgent }) {
  const { _ } = useTranslation()
  const r = agent.routine
  if (!r) return null
  const forLabel = _('for')
  const stuck = typeof r.waitingSince === 'number' && serverNow() - r.waitingSince > STALE_TASK_MS
  return (
    <div className="card now-card py-3 px-4">
      <div className="now-card-head">
        <span className="tag routine">{_('Routine')}</span>
        <strong>
          <span className="mono">{`${r.id} `}</span>
          {r.name || _('(no name)')}
        </strong>
        <Since since={r.startedAt} label={_('Running for')} className="state routine" />
        {typeof r.limitMs === 'number' ? <span className="muted">{_('Up to {{duration}}', { duration: duration(r.limitMs) })}</span> : null}
        <span className="flex-1" />
        <ActButton
          className="small danger"
          title={_('Stops it and cancels the task it is doing; the model is woken to see the result')}
          run={actions.stopRoutine}
          ok={_('Routine stopped')}
          after={() => void refresh()}
        >
          {_('Stop the routine')}
        </ActButton>
      </div>
      <div className="flex gap-5.5 mt-0.5 mb-2">
        <Counter value={num(r.calls)} label={r.calls === 1 ? _('tool call') : _('tool calls')} />
        <Counter value={num(r.tasks)} label={r.tasks === 1 ? _('task') : _('tasks')} />
        <Counter value={num(r.errors ?? 0)} label={r.errors === 1 ? _('error') : _('errors')} tone={(r.errors ?? 0) > 0 ? 'bad' : ''} />
      </div>
      {r.waiting ? (
        <div className="now-row">
          <span className="now-key">{_('Waiting on')}</span>
          <div className="now-val now-tool flex gap-2 items-baseline min-w-0">
            <WaitingText waiting={r.waiting} />
            {typeof r.waitingSince === 'number' ? (
              <Since
                since={r.waitingSince}
                label={forLabel}
                className={stuck ? 'state warn' : 'muted'}
                title={stuck ? _('This step has waited a long time; it may be stuck') : ''}
              />
            ) : null}
          </div>
        </div>
      ) : null}
      <p className="hint">
        {withLink(
          _("The arguments and results of every step are in this run's block on the {{link}} (open “Every step”).", { link: LINK }),
          <a href="#chat">{_('Chat page')}</a>,
        )}
      </p>
    </div>
  )
}

function taskLine(task: TaskView): string {
  const p = task.progress
  const progress = p && typeof p.done === 'number' && typeof p.total === 'number' && p.total > 0 ? ` ${p.done}/${p.total}` : ''
  return `${taskName(task.type)}${progress}`
}

function CancelButton({ id, label }: { id?: string; label?: string }) {
  const { _ } = useTranslation()
  return (
    <ActButton className="small danger" run={() => actions.cancelTask(id)} ok={id ? _('Canceled') : _('All canceled')} after={() => void refresh()}>
      {label ?? _('Cancel')}
    </ActButton>
  )
}

function BodyCard({ agent }: { agent: NowAgent }) {
  const { _ } = useTranslation()
  const body = agent.body ?? {}
  const task = body.task
  const queue = body.queue ?? []
  const stale = taskStaleMs(task)
  const p = task?.progress
  const stuck = stale > STALE_TASK_MS
  return (
    <div className="card now-card py-3 px-4">
      <div className="now-card-head">
        <span className="tag body">{_('Body')}</span>
        {task ? <strong>{taskLine(task)}</strong> : <strong>{queue.length === 1 ? _('1 task queued') : _('{{n}} tasks queued', { n: queue.length })}</strong>}
        {task ? <span className="mono muted">{`${task.type} · ${task.id}`}</span> : null}
        {task?.startedAt ? <Since since={task.startedAt} label={_('for')} className="muted" /> : null}
        <span className="flex-1" />
        <CancelButton label={queue.length > 0 ? _('Cancel all') : _('Cancel')} />
      </div>
      {task ? <ProgressBar ratio={taskProgress(task)} tone={stuck ? 'warn' : 'body'} /> : null}
      {task && (stuck || p?.phase || p?.note) ? (
        <p className={stuck ? 'warn' : 'muted'} title={stuck ? _('The progress the body reports has stayed at the same number') : ''}>
          {stuck
            ? _('Task progress has not moved for {{duration}}; it may be stuck. {{phase}}', { duration: duration(stale), phase: p?.phase ?? '' })
            : [p?.phase, p?.note].filter(Boolean).join(' · ')}
        </p>
      ) : null}
      {queue.length > 0 ? (
        <>
          <h4>{_('Queued next ({{n}})', { n: queue.length })}</h4>
          <ul className="plain">
            {queue.map((q) => (
              <li key={q.id}>
                <span className="grow">
                  {taskLine(q)}
                  <span className="mono muted">{`  ${q.type} · ${q.id}`}</span>
                </span>
                <CancelButton id={q.id} />
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  )
}

/** Since when the model API has kept failing, how many times, when it retries, the last error. */
const outageSince = (o: Outage): string =>
  o.failures === 1
    ? _('Failed once since {{since}}; retrying at {{time}}. {{error}}', { since: when(o.since ?? 0), time: clock(o.nextRetryAt), error: o.lastError })
    : _('Failed {{failures}} times in a row since {{since}}; retrying at {{time}}. {{error}}', {
        since: when(o.since ?? 0),
        failures: o.failures,
        time: clock(o.nextRetryAt),
        error: o.lastError,
      })

/** How much of its history a line remembers, and when it compacts. */
function memoryText(hist: LineHistory): string {
  const tokens = compact(hist.estimatedTokens)
  let text = hist.turns === 1 ? _('1 turn, about {{tokens}} tokens', { tokens }) : _('{{turns}} turns, about {{tokens}} tokens', { turns: hist.turns, tokens })
  if (hist.threshold) text = _('{{memory}} (compacts at {{threshold}})', { memory: text, threshold: compact(hist.threshold) })
  if (hist.hasSummary) text = _('{{memory}}; older turns are already compacted into a summary', { memory: text })
  return text
}

/** How the last routine went: its status and end time, then what it did. */
function routineResult(last: RoutineView): string {
  const known = own(RUN_STATES, last.status)
  const status = known ? t(known) : (last.status ?? '')
  const head = last.endedAt ? _('{{status}}, {{time}}', { status, time: when(last.endedAt) }) : status
  const seconds = Math.round((Number(last.waitedMs) || 0) / 100) / 10
  const waits = last.waits ?? 0
  const facts = [
    last.calls === 1 ? _('1 tool call') : _('{{n}} tool calls', { n: num(last.calls) }),
    last.tasks === 1 ? _('1 task started') : _('{{n}} tasks started', { n: num(last.tasks) }),
    waits > 0 ? (waits === 1 ? _('waited once, {{seconds}} s in all', { seconds }) : _('waited {{n}} times, {{seconds}} s in all', { n: waits, seconds })) : '',
    last.errors > 0 ? (last.errors === 1 ? _('1 error') : _('{{n}} errors', { n: last.errors })) : '',
  ].filter(Boolean)
  return _('{{status}}: {{facts}}', { status: head, facts: facts.reduce((earlier, next) => _('{{earlier}}, {{next}}', { earlier, next })) })
}

/** Whether the fold was open, kept while moving between pages. */
let moreWasOpen = false

/** What is seldom looked at: each line's model, last call and memory; the last routine; recently finished tasks. */
function DetailsFold({ s, agents, owner }: { s: PanelState; agents: NowAgent[]; owner: NowAgent | undefined }) {
  const { _, t } = useTranslation()
  const [open, setOpen] = useState(moreWasOpen)
  const many = agents.length > 1
  const recent = [...((s.overview as NowOverview | null)?.tasks?.recent ?? [])].sort((x, y) => (y.finishedAt ?? 0) - (x.finishedAt ?? 0)).slice(0, 6)
  const last = owner?.lastRoutine
  return (
    <details
      className="card fold now-more py-2.5 px-4"
      open={open}
      onToggle={(ev) => {
        moreWasOpen = ev.currentTarget.open
        setOpen(moreWasOpen)
      }}
    >
      <summary>{_('Models, last routine, recently finished tasks')}</summary>
      {agents.map((a) => {
        const m = a.model ?? {}
        const report = a.lastReport
        const reportType = report ? own(REPORT_TYPES, report.type) : undefined
        return (
          <AgentFacts key={a.agent} title={many ? agentLabel(a) : null}>
            <Kv
              pairs={[
                [
                  _('Model in use'),
                  m.provider || m.model ? (
                    <ModelPicker key="model" agent={a} s={s} />
                  ) : (
                    <span key="none" className="bad">
                      {_('Not set up yet')}
                    </span>
                  ),
                ],
                [_('Last call'), <LastCallText key="last" lc={m.lastCall} />],
                m.state === 'outage' && m.outage
                  ? [
                      _('Outage'),
                      <span key="outage" className="bad">
                        {outageSince(m.outage)}
                      </span>,
                    ]
                  : null,
                a.history ? [_('What it remembers'), memoryText(a.history)] : null,
                report
                  ? [
                      _('Last sent to the talk line'),
                      _('{{time}}, {{type}}: {{text}}', { time: when(report.time), type: reportType ? t(reportType) : report.type, text: report.text }),
                    ]
                  : null,
              ]}
            />
          </AgentFacts>
        )
      })}
      {last ? (
        <>
          <h4>{_('Last routine')}</h4>
          <Kv
            pairs={[
              [
                _('Which'),
                <span key="which">
                  <span className="mono">{`${last.id} `}</span>
                  {last.name || _('(no name)')}
                </span>,
              ],
              [_('Result'), routineResult(last)],
              last.endingText || last.ending ? [_('How it ended'), last.endingText ?? String(last.ending)] : null,
            ]}
          />
        </>
      ) : null}
      {recent.length > 0 ? (
        <>
          <h4>{_('Recently finished tasks')}</h4>
          <ul className="plain">
            {recent.map((task) => (
              <li key={task.id}>
                <Badge text={taskState(task.state)} tone={task.state === 'done' ? 'ok' : task.state === 'failed' ? 'bad' : ''} />
                <span className="grow">
                  {taskName(task.type)}
                  <span className="mono muted">{`  ${task.type} · ${task.id}`}</span>
                  {task.error ? (
                    <span className="bad">{` — ${task.error.message ? _('{{code}}: {{message}}', { code: task.error.code, message: task.error.message }) : task.error.code}`}</span>
                  ) : null}
                </span>
                {task.finishedAt ? <span className="muted">{when(task.finishedAt)}</span> : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </details>
  )
}

function AgentFacts({ title, children }: { title: string | null; children: ReactNode }) {
  return (
    <>
      {title ? <h4>{title}</h4> : null}
      {children}
    </>
  )
}

function WatchersNowCard({ watchers, two }: { watchers: NonNullable<PanelState['overview']>['watchers']; two: boolean }) {
  const { _ } = useTranslation()
  const active = (watchers ?? []).filter((w) => w.trigger.kind !== 'time' || !w.enabled)
  if (active.length === 0) return null
  return (
    <div className="card now-card py-3 px-4 now-watchers">
      <div className="now-card-head">
        <span className="tag routine">{_('Watchers')}</span>
        <strong>{_('{{count}} active', { count: active.filter((w) => w.enabled).length })}</strong>
        {active.some((w) => !w.enabled) ? <span className="muted">{_('{{count}} disabled', { count: active.filter((w) => !w.enabled).length })}</span> : null}
      </div>
      <ul className="plain">
        {active.map((w) => (
          <WatcherRow key={w.id} w={w} two={two} compact />
        ))}
      </ul>
    </div>
  )
}

/** The top of the page: the headline and each line's cards. */
export function Work() {
  const { _ } = useTranslation()
  const s = usePanel()
  // Tool arguments name items: show them once their names arrive
  useItemNames()
  const agents = agentsOf(s)
  const owner = bodyAgent(s.status) as NowAgent | undefined
  const head = headline(s)
  const many = agents.length > 1
  const body = owner?.body ?? {}
  const quiet: string[] = []
  if (owner && !owner.routine) quiet.push(_('no routine running'))
  if (owner && !body.task && (body.queue ?? []).length === 0)
    quiet.push(body.error ? _('cannot see the body ({{error}})', { error: body.error }) : _('the body has no task'))
  const facts = quiet.join(_('; '))
  return (
    <>
      <div className={`now-head pt-0.5 px-0.5 ${head.tone}`}>
        <div className="now-headline flex items-baseline gap-2.5 flex-wrap narrow:block">
          <span className={`pulse ${head.tone}`} aria-hidden="true" />
          <span className="now-text text-[24px] font-bold leading-[1.25] in-[.now-head.bad]:text-bad narrow:text-[19px]">{head.text}</span>
          {head.since !== undefined ? (
            <Since since={head.since} label={_('for')} className="now-since text-[15px] text-muted tabular-nums narrow:ml-2" />
          ) : null}
        </div>
        {head.sub ? <div className="now-sub text-muted mt-0.5 wrap-anywhere in-[.now-head.warn]:text-warn">{head.sub}</div> : null}
      </div>
      {agents
        .filter((a) => a.waitingAnswer)
        .map((a) => (
          <WaitingCard key={`waiting-${a.agent}`} agent={a} />
        ))}
      {agents
        .filter((a) => a.turn)
        .map((a) => (
          <TurnCard key={`turn-${a.agent}`} agent={a} many={many} />
        ))}
      {owner?.routine ? <RoutineCard agent={owner} /> : null}
      <WatchersNowCard watchers={s.overview?.watchers} two={many} />
      {owner && (body.task || (body.queue ?? []).length > 0) ? <BodyCard agent={owner} /> : null}
      {quiet.length > 0 && agents.length > 0 ? (
        <p className="now-quiet mx-0.5 my-0 text-md muted">{_('{{facts}}.', { facts: facts.charAt(0).toUpperCase() + facts.slice(1) })}</p>
      ) : null}
      {agents.length > 0 ? <DetailsFold s={s} agents={agents} owner={owner} /> : null}
    </>
  )
}
