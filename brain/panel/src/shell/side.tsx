'use client'

// The status area that is always there: a player card (name, online or not, health and position: the body's things),
// and under it, for a bot on its own, one status card per line. In a squad the card stands in the list of its bots
// (roster.tsx) instead. The model, the routine (its background script) and the body (its task in
// the game) are three kinds of "working", written apart. Routines and body tasks hang under the line that has the body.

import { useState } from 'react'
import { ActButton, LINK, Choices, ProgressBar, Since, withLink } from '@/components/ui'
import { FoodIcon, HeartIcon, PlayerHead } from '@/components/sprites'
import { N_, useTranslation } from '@/i18n'
import { act } from '@/lib/api'
import { type PanelState, actions, agentHint, agentLabel, bodyAgent, botSkin, environmentOf, presenceOf, refresh, serverNow, usePanel } from '@/lib/data'
import { clock, compact, dotted, duration, listed, num } from '@/lib/format'
import { dimName, pos, taskName } from '@/lib/game'
import { CLOSING_HINT, closingNow } from '@/lib/logmodel'
import { useSquad } from '@/lib/squad'
import { type ModelStateView, STALE_TASK_MS, modelState, taskProgress, taskStaleMs } from '@/lib/status'
import { toast } from '@/lib/toast'
import type { AgentView } from '@/lib/types'
import { Roster } from './roster'
import type { Route } from './route'

/** How the last routine ended: goes in the middle of a sentence, lower case. */
const LAST_RUN_STATES: Record<string, string> = {
  done: N_('finished'),
  failed: N_('stopped on an error'),
  stopped: N_('was stopped'),
  limit: N_('stopped at the limit'),
}

function StateChip({ s }: { s: ModelStateView }) {
  const className = `state ${s.tone}`
  if (s.since !== undefined) return <Since since={s.since} label={s.text} className={className} title={s.hint ?? ''} />
  return (
    <span className={className} title={s.hint ?? ''}>
      {s.text}
    </span>
  )
}

// ── The player card ──

/** Which world this panel is connected to: the band at the very top, red for production. Unnamed: a quiet pointer to where to name it. */
function EnvBand({ s }: { s: PanelState }) {
  const { _ } = useTranslation()
  const env = environmentOf(s.status)
  if (!s.status) return null
  if (env.tone === 'none') {
    return (
      <a
        className="env-band none"
        href="#settings/player"
        title={_('Name this world under “Settings → Player” (say “Test world” or “Production world”), so two open panels are never mixed up')}
      >
        {_('This world has no name yet')}
      </a>
    )
  }
  return (
    <div
      className={`env-band ${env.tone}`}
      role="note"
      aria-label={_('This panel is connected to: {{server}}', { server: env.name })}
      title={env.rules ? _('Rules here: {{rules}}', { rules: env.rules }) : _('The world this panel shows (change its name under “Settings → Player”)')}
    >
      <span className="size-2.25 rounded-[2px] bg-current flex-none" aria-hidden="true" />
      <span className="truncate flex-1 min-w-0">{env.name}</span>
      {env.rules ? (
        <a className="text-xs font-medium [color:inherit] opacity-85" href="#settings/player">
          {_('Rules')}
        </a>
      ) : null}
    </div>
  )
}

function PlayerCard({ s }: { s: PanelState }) {
  const { _ } = useTranslation()
  const o = s.overview
  const live = s.live
  const name = o?.bot?.name ?? live?.name ?? '…'
  const connected = o?.bridge?.state === 'connected'
  const { online, why } = presenceOf(s)
  const st = o?.bot?.status
  const where = online ? `${dimName(live?.dim ?? st?.dim)} · ${pos(live?.block ?? st?.block ?? st?.pos)}` : ''
  const toggle = !connected ? null : online ? (
    <ActButton
      className="small quiet"
      title={_('Make it leave the game (its inventory and position are saved)')}
      run={() => (confirm(_('Take {{name}} offline? The task it is doing will be interrupted.', { name })) ? actions.despawn() : undefined)}
      ok={_('Took it offline')}
      after={() => void refresh()}
    >
      {_('Take offline')}
    </ActButton>
  ) : (
    <ActButton className="small primary" title={_('Make it join the game')} run={actions.spawn} ok={_('Brought it online')} after={() => void refresh()}>
      {_('Bring online')}
    </ActButton>
  )
  const absent = {
    idle: {
      tone: 'idle',
      text: _('Nobody around; went offline by itself'),
      title: _(
        '“Automatic presence” is on: with no real players on the server and nothing on its hands, it went offline by itself when the time came. It comes back by itself when a real player joins, you send an instruction from the panel, or one of its reminders is due.',
      ),
    },
    owner: {
      tone: 'idle',
      text: _('Offline (your choice)'),
      title: _('You clicked “Take offline” on the panel. It does not come back by itself when someone joins; click “Bring online”.'),
    },
    gone: {
      tone: 'warn',
      text: _('Not online'),
      title: _('You want it online, but it is not in the game: it may have been kicked or lost its connection. Click “Bring online” to call it back.'),
    },
  }[why ?? 'gone']
  const bridge = o?.bridge?.state
  const state = !o ? (
    <span className="muted">{s.error ? _('Cannot reach the brain') : '…'}</span>
  ) : !connected ? (
    <span className="state bad">
      {bridge === 'unconfigured' ? _('Game not configured yet') : bridge === 'connecting' ? _('Connecting to the game') : _('Game not connected')}
    </span>
  ) : online ? (
    <>
      <span className="state ok">{_('Online')}</span>
      <span className="muted">{where}</span>
    </>
  ) : (
    <span className={`state ${absent.tone}`} title={absent.title}>
      {absent.text}
    </span>
  )
  return (
    <div className="pcard flex gap-2.5 items-start pt-0.5 pb-1 px-0.5">
      <PlayerHead name={name} skin={botSkin(o)} scale={5} />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 text-lg font-[650] leading-[1.3]">
          <span className="flex-1 min-w-0 overflow-hidden text-ellipsis">{name}</span>
          {toggle}
        </div>
        <div className="flex flex-wrap gap-x-2 gap-y-0.5 items-center text-sm">{state}</div>
        {!online && why === 'idle' ? <div className="text-xs text-muted mt-0.25">{_('Back when someone comes')}</div> : null}
        {online && live?.online ? (
          <div
            className="[&_span]:mr-2 flex items-center gap-1 mt-0.75 text-sm tabular-nums"
            title={_('Health {{health}} / {{maxHealth}}, food {{food}} / 20', {
              health: live.health ?? '?',
              maxHealth: live.maxHealth ?? 20,
              food: live.food ?? '?',
            })}
          >
            <HeartIcon scale={1} />
            <span className={live.health != null && live.health <= 6 ? 'bad' : ''}>{live.health == null ? '?' : String(Math.ceil(live.health))}</span>
            <FoodIcon scale={1} />
            <span className={live.food != null && live.food <= 6 ? 'bad' : ''}>{live.food == null ? '?' : String(live.food)}</span>
            {live.settings?.invulnerable ? (
              <span className="chip" title={_('Takes no damage, and mobs do not target it')}>
                {_('Invulnerable')}
              </span>
            ) : null}
            {live.threat ? (
              <span className={`chip ${live.threat.state === 'fight' ? 'warn' : 'bad'}`} title={(live.threat.threats ?? []).map((t) => t.kind).join(_(', '))}>
                {live.threat.state === 'fight'
                  ? _('Fighting')
                  : live.threat.state === 'evade'
                    ? _('Getting away')
                    : live.threat.state === 'cornered'
                      ? _('Cornered')
                      : _('Under threat')}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}

// ── Each line's status card ──

export function ModelPicker({ agent, s }: { agent: AgentView; s: PanelState }) {
  const { _ } = useTranslation()
  const [picked, setPicked] = useState<string | null>(null)
  const o = s.overview
  const choices = o?.models ?? []
  const m = agent.model ?? {}
  // What this line uses now: the brain's own answer when it gives one (matched by name when there are no ids), else the global current model
  const byLabel = choices.find((c) => c.providerLabel === m.provider && c.label === m.model)
  const current =
    m.providerId && m.modelId
      ? `${m.providerId}/${m.modelId}`
      : byLabel
        ? `${byLabel.providerId}/${byLabel.modelId}`
        : o?.provider
          ? `${o.provider.id}/${o.provider.modelId}`
          : ''
  return (
    <select
      className="py-0.75 px-1.5 text-sm text-muted bg-transparent border-line mb-1.25 hover:border-line-strong hover:text-text"
      aria-label={_('Model used by {{line}}', { line: agentLabel(agent) })}
      title={_('A change takes effect from the next turn; no restart needed')}
      disabled={choices.length === 0 || picked !== null}
      value={picked ?? current}
      onChange={async (ev) => {
        const select = ev.currentTarget
        const value = select.value
        const [providerId, modelId] = value.split('/')
        if (!providerId || !modelId) return
        const chosen = select.selectedOptions[0]?.textContent ?? ''
        setPicked(value)
        await act(
          () => actions.switchModel(agent.agent, providerId, modelId),
          _('{{line}} now uses {{model}}, from the next turn', { line: agentLabel(agent), model: chosen }),
        )
        select.blur()
        await refresh()
        setPicked(null)
      }}
    >
      {current === '' ? <option value="">{choices.length === 0 ? _('No model set up yet') : _('No model chosen yet')}</option> : null}
      <Choices of={choices.map((c) => [`${c.providerId}/${c.modelId}`, `${c.providerLabel} / ${c.label}`])} />
    </select>
  )
}

function RoutineRow({ agent }: { agent: AgentView }) {
  const { _, t } = useTranslation()
  const r = agent.routine
  if (!r) {
    const last = agent.lastRoutine
    const status = last ? (LAST_RUN_STATES[last.status ?? ''] ? t(LAST_RUN_STATES[last.status ?? ''] ?? '') : last.status) : ''
    return (
      <div className="lane-row">
        <span className="text-faint text-xs leading-5">{_('Routine')}</span>
        <span className="min-w-0 muted">{last ? _('None running (last: {{id}}, {{status}})', { id: last.id, status }) : _('None running')}</span>
      </div>
    )
  }
  const over = typeof r.limitMs === 'number' && serverNow() - r.startedAt > r.limitMs * 0.9
  return (
    <div className="lane-row active">
      <span className="text-faint text-xs leading-5">{_('Routine')}</span>
      <div className="min-w-0">
        <div className="flex gap-1.5 items-baseline">
          <span className="mono">{r.id}</span>
          <span className="truncate min-w-0 font-[550] narrow:in-[.side-status]:whitespace-normal narrow:in-[.side-status]:wrap-anywhere" title={r.name}>
            {r.name || _('(no name)')}
          </span>
        </div>
        <div className="flex flex-wrap gap-x-2 gap-y-0 text-xs items-center">
          <Since since={r.startedAt} label={_('Running for')} className={`state ${over ? 'warn' : 'routine'}`} />
          <span className="muted">
            {dotted([
              r.calls === 1 ? _('1 call') : _('{{n}} calls', { n: num(r.calls) }),
              r.errors > 0 ? (r.errors === 1 ? _('1 failed') : _('{{n}} failed', { n: r.errors })) : null,
            ])}
          </span>
        </div>
      </div>
      <ActButton
        className="small danger"
        title={_('Stop this routine; the task it is doing is canceled too, and the model is woken to see the result')}
        run={actions.stopRoutine}
        ok={_('Routine stopped')}
        after={() => void refresh()}
      >
        {_('Stop routine')}
      </ActButton>
    </div>
  )
}

function BodyRow({ agent }: { agent: AgentView }) {
  const { _ } = useTranslation()
  const body = agent.body ?? {}
  const task = body.task
  const queue = body.queue ?? []
  if (!task) {
    return (
      <div className="lane-row">
        <span className="text-faint text-xs leading-5">{_('Body')}</span>
        <span className="min-w-0 muted">
          {body.error
            ? _('Cannot see it ({{error}})', { error: body.error })
            : queue.length > 0
              ? queue.length === 1
                ? _('1 task queued')
                : _('{{n}} tasks queued', { n: queue.length })
              : _('No tasks')}
        </span>
        {queue.length > 0 ? (
          <ActButton className="small danger" run={() => actions.cancelTask()} ok={_('Canceled')} after={() => void refresh()}>
            {_('Cancel')}
          </ActButton>
        ) : null}
      </div>
    )
  }
  const ratio = taskProgress(task)
  const stale = taskStaleMs(task)
  const p = task.progress
  return (
    <div className="lane-row active">
      <span className="text-faint text-xs leading-5">{_('Body')}</span>
      <div className="min-w-0">
        <div className="flex gap-1.5 items-baseline">
          <span className="truncate min-w-0 font-[550] narrow:in-[.side-status]:whitespace-normal narrow:in-[.side-status]:wrap-anywhere">
            {taskName(task.type)}
          </span>
          {p && typeof p.done === 'number' && typeof p.total === 'number' && p.total > 0 ? <span className="mono muted">{`${p.done}/${p.total}`}</span> : null}
        </div>
        <ProgressBar ratio={ratio} tone={stale > STALE_TASK_MS ? 'warn' : 'body'} />
        <div className="flex flex-wrap gap-x-2 gap-y-0 text-xs items-center">
          {stale > STALE_TASK_MS ? (
            <span
              className="state warn"
              title={_('The task has made no progress for {{time}} (the body keeps reporting the same number); it may be stuck. You can cancel it.', {
                time: duration(stale),
              })}
            >
              {_('No progress for {{time}}', { time: duration(stale) })}
            </span>
          ) : p?.phase ? (
            <span className="muted">{p.phase}</span>
          ) : null}
          {queue.length > 0 ? <span className="muted">{queue.length === 1 ? _('1 more queued') : _('{{n}} more queued', { n: queue.length })}</span> : null}
        </div>
      </div>
      <ActButton
        className="small danger"
        title={_('Cancel this task (queued ones stay)')}
        run={() => actions.cancelTask(task.id)}
        ok={_('Canceled')}
        after={() => void refresh()}
      >
        {_('Cancel')}
      </ActButton>
    </div>
  )
}

/** The work line asked something and nobody has passed an answer back: everything stops here, so it stands out. */
function WaitingRow({ agent }: { agent: AgentView }) {
  const { _ } = useTranslation()
  const w = agent.waitingAnswer
  if (!w) return null
  return (
    <div className="mt-0.5 mb-1.75 py-1.75 px-2.25 border border-[#6a531d] rounded-md bg-[#1d190e]" role="status">
      <div>
        <Since since={w.since} label={_('Waiting for an answer')} className="state warn" />
      </div>
      <div className="text-md wrap-anywhere my-0.5">{w.text}</div>
      <div className="hint m-0">
        {withLink(_('Reply on the {{page}} and the talk line passes it on.', { page: LINK }), <a href="#chat">{_('Chat page')}</a>)}
      </div>
    </div>
  )
}

function LineCard({ agent, ownsBody, alone, s }: { agent: AgentView; ownsBody: boolean; alone: boolean; s: PanelState }) {
  const { _, t } = useTranslation()
  const st = modelState(agent)
  const m = agent.model ?? {}
  const turn = agent.turn
  const outage = m.state === 'outage' ? m.outage : undefined
  const closing = turn && closingNow(turn)
  // Helpers the talk line sent off: how many are thinking (the details are on the "Now" page)
  const helpers = agent.agent === 'talk' ? (s.status?.helpers?.running ?? []) : []
  const steps = helpers.map((r) => _('{{id}} step {{step}}', { id: r.id, step: r.steps + (r.thinkingSince !== undefined ? 1 : 0) })).join(_(', '))
  return (
    <section className={`line-card border border-line rounded-lg bg-bg pt-2.25 pb-1 px-2.5 agent-${agent.agent}`} aria-label={agentLabel(agent)}>
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <span className="font-[650]" title={agentHint(agent)}>
          {alone ? _('Model') : agentLabel(agent)}
        </span>
        <StateChip s={st} />
      </div>
      <ModelPicker agent={agent} s={s} />
      {outage ? (
        <div className="lane-note bad">
          {outage.failures === 1
            ? _('Failed once; retrying at {{time}}', { time: clock(outage.nextRetryAt) })
            : _('Failed {{n}} times in a row; retrying at {{time}}', { n: outage.failures, time: clock(outage.nextRetryAt) })}
        </div>
      ) : turn ? (
        <div className="lane-note muted" title={closing ? t(CLOSING_HINT) : (turn.about ?? '')}>
          {dotted([
            _('Turn {{turn}}', { turn: turn.id }),
            !!turn.maxSteps && _('{{steps}}/{{max}} steps', { steps: turn.steps ?? 0, max: turn.maxSteps }),
            closing && _('at the limit, wrapping up'),
            turn.about,
          ])}
        </div>
      ) : null}
      {agent.pending > 0 ? (
        <div className="lane-note muted">
          {agent.pending === 1 ? _('1 more thing is waiting for it') : _('{{n}} more things are waiting for it', { n: agent.pending })}
        </div>
      ) : null}
      {helpers.length > 0 ? (
        <a
          className="lane-note block text-model no-underline hover:underline"
          href="#now"
          title={helpers.map((r) => _('{{id}}: {{task}}', { id: r.id, task: r.task.split('\n', 1)[0] ?? '' })).join('\n')}
        >
          {_('Helpers thinking ({{n}}): {{steps}}', { n: helpers.length, steps })}
        </a>
      ) : null}
      <WaitingRow agent={agent} />
      {ownsBody ? (
        <>
          <RoutineRow agent={agent} />
          <BodyRow agent={agent} />
        </>
      ) : null}
    </section>
  )
}

export function StopAll({ s, short = false }: { s: PanelState; short?: boolean }) {
  const { _ } = useTranslation()
  // With other bots on the same panel, the button says whom it stops
  const name = useSquad() ? s.overview?.bot?.name : undefined
  const agents = s.status?.agents ?? []
  // Brains with the stop-everything endpoint can interrupt the step being thought about too; others only routines and tasks
  const working = agents.filter((a) => a.agent !== 'talk')
  // Helpers the talk line sent off count as well: "Stop everything" stops them too
  const helpers = s.status?.helpers?.running?.length ?? 0
  const busy =
    helpers > 0 ||
    working.some(
      (a) =>
        a.routine ||
        a.body?.task ||
        (a.body?.queue ?? []).length > 0 ||
        (s.status?.source === 'status' && (a.model?.state === 'thinking' || a.model?.state === 'tools')),
    )
  return (
    <ActButton
      className={`stop-all${busy ? ' armed' : ''}`}
      disabled={!busy}
      title={
        busy
          ? _(
              'Stop everything: interrupt the step the work line is thinking about, stop the routine, cancel every task the body is doing or has queued, and stop the helpers that are thinking (what they have worked out is still handed back to the talk line)',
            )
          : _('Nothing is running right now')
      }
      run={actions.stopAll}
      after={(res) => {
        if (!res) return
        const what = listed([
          res.turn ? _('interrupted the step it was thinking about') : '',
          res.routine ? (typeof res.routine === 'string' ? _('stopped routine {{id}}', { id: res.routine }) : _('stopped the routine')) : '',
          res.tasks > 0 ? (res.tasks === 1 ? _('canceled 1 task') : _('canceled {{n}} tasks', { n: res.tasks })) : '',
          res.helpers > 0 ? (res.helpers === 1 ? _('stopped 1 helper') : _('stopped {{n}} helpers', { n: res.helpers })) : '',
        ])
        toast(what ? _('Stopped: {{what}}', { what }) : _('Nothing to stop'))
        void refresh()
      }}
    >
      {name ? _('Stop {{name}}', { name }) : short ? _('Stop all') : _('Stop everything')}
    </ActButton>
  )
}

/** The brain cannot be reached: what is below is how things looked before, and that has to be said plainly. */
function LostBanner({ lostAt }: { lostAt: number }) {
  const { _ } = useTranslation()
  return (
    <div className="py-2 px-2.5 border border-[#7a2e2a] rounded-lg bg-bad-bg text-[#ffd0cc] text-md" role="alert">
      <strong className="mr-2 text-white">{_('Cannot reach the brain process')}</strong>
      <Since since={lostAt} label={_('for')} />
      <p className="mt-1 mb-0 text-xs text-[#f0b3ae]">
        {_(
          'It may not be running, or the network between this computer and it is down. Below is how things looked just before the connection dropped; it recovers by itself once reconnected.',
        )}
      </p>
    </div>
  )
}

/** The list of the squad's bots, or the player card and the lines: the top of the side bar. In the narrow screen's sheet, "Stop" is on the bar above it. */
export function SideStatus({ sheet = false, route }: { sheet?: boolean; route: Route }) {
  const { _ } = useTranslation()
  const s = usePanel()
  const agents = s.status?.agents ?? []
  const owner = bodyAgent(s.status)
  const squad = useSquad()
  return (
    <>
      <EnvBand s={s} />
      {s.lostAt !== null ? <LostBanner lostAt={s.lostAt} /> : null}
      {squad && !sheet ? (
        <Roster
          squad={squad}
          route={route}
          card={
            <>
              <PlayerCard s={s} />
              <StopAll s={s} />
            </>
          }
        />
      ) : (
        <PlayerCard s={s} />
      )}
      {squad ? null : (
        <div className="lines-head flex items-center justify-between gap-2 mt-0.5">
          <span className="text-xs text-faint tracking-[0.04em]">{agents.length > 1 ? _('Both lines') : _('What it is doing')}</span>
          {sheet ? null : <StopAll s={s} />}
        </div>
      )}
      {squad ? agents.map((a) => <WaitingRow key={a.agent} agent={a} />) : null}
      {squad ? null : agents.length === 0 ? (
        <p className="muted px-1">{s.error ? _('Cannot reach the brain process: {{error}}', { error: s.error }) : _('Asking the brain…')}</p>
      ) : (
        agents.map((a) => <LineCard key={a.agent} agent={a} ownsBody={a === owner} alone={agents.length === 1} s={s} />)
      )}
    </>
  )
}

/** The bottom of the side bar: the game connection and today's usage. */
export function SideFoot() {
  const { _ } = useTranslation()
  const s = usePanel()
  const o = s.overview
  if (!o) return <div className="side-foot flex flex-col gap-0.5 text-xs muted">{s.error ?? ''}</div>
  const b = o.bridge ?? {}
  const u = o.usage?.today
  const limit = o.usage?.dailyTokenLimit ?? 0
  const cached = u?.cacheReadTokens ?? 0
  const freshInput = u ? Math.max(0, u.inputTokens - cached) : 0
  const used = u ? freshInput + u.outputTokens : 0
  const bridgeText =
    b.state === 'connected'
      ? _('Connected')
      : b.state === 'connecting'
        ? _('Connecting now')
        : b.state === 'unconfigured'
          ? _('Not configured yet')
          : _('Not connected')
  const usage = u
    ? { calls: num(u.calls), fresh: num(freshInput), cached: num(cached), output: num(u.outputTokens), limit: num(limit) }
    : undefined
  return (
    <div className="side-foot flex flex-col gap-0.5 text-xs">
      <div
        className="flex gap-2 items-center whitespace-nowrap overflow-hidden"
        title={b.lastError && b.state !== 'connected' ? b.lastError : (b.address ?? '')}
      >
        <span className="muted">{_('Game')}</span>
        <span className={`state text-xs ${b.state === 'connected' ? 'ok' : b.state === 'connecting' ? 'warn' : 'bad'}`}>{bridgeText}</span>
        {o.server?.tps !== undefined && o.server?.tps !== null ? <span className="muted">{`TPS ${o.server.tps}`}</span> : null}
      </div>
      {u ? (
        <div
          className="flex gap-2 items-center whitespace-nowrap overflow-hidden"
          title={
            limit > 0
              ? _('Model calls today: {{calls}}; fresh input {{fresh}} tokens (+ {{cached}} from cache), output {{output}}; daily limit {{limit}}', usage)
              : _('Model calls today: {{calls}}; fresh input {{fresh}} tokens (+ {{cached}} from cache), output {{output}}', usage)
          }
        >
          <span className="muted">{_('Used today')}</span>
          <span>{[u.calls === 1 ? _('1 call') : _('{{n}} calls', { n: num(u.calls) }), _('{{n}} tokens', { n: compact(used) })].join(' · ')}</span>
          {limit > 0 ? <span className={used > limit * 0.9 ? 'bad' : 'muted'}>{`/ ${compact(limit)}`}</span> : null}
        </div>
      ) : null}
    </div>
  )
}
