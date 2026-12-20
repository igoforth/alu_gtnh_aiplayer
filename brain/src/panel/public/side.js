// 常驻的状态区：一张玩家卡（名字、在不在线、血量位置这些身体的事），下面每条线一张状态卡。
// 现在后端只有一条线（main）；设计上是“对话”“干活”两条，各用各的模型、各有各的状态。例程和身体的任务挂在管身体的那条线下面。
// 三种“在干活”分开写：模型（空闲 / 正在想第几步 / 在执行工具 / 接口故障）、例程（它写的后台脚本）、身体（游戏里的任务）。

import { _ } from './i18n.js'
import { actions, agentHint, agentLabel, bodyAgent, environmentOf, presenceOf, refresh, serverNow, state } from './data.js'
import { foodIcon, heartIcon, playerHead } from './items.js'
import { CLOSING_HINT, closingNow } from './logmodel.js'
import { LINK, act, button, clock, compact, dimName, duration, h, num, pos, progressBar, put, taskName, toast, withLink } from './ui.js'

/** 模型一步想了这么久算“比平时久”（默认的接口超时是 120 秒）。 */
export const SLOW_STEP_MS = 90_000
/** 身体的任务这么久进度没动算“可能卡住了”。 */
export const STALE_TASK_MS = 120_000

/** 任务 id → 上一次看到的进度和时刻：用来看出“进度很久没动”。 */
const progressSeen = new Map()

/** 这个任务的进度多久没动了（毫秒）；没有进度可看的返回 0。 */
export function taskStaleMs(task) {
  if (!task || task.state !== 'running') return 0
  const now = serverNow()
  const mark = `${task.progress?.done ?? ''}/${task.progress?.total ?? ''}/${task.progress?.phase ?? ''}`
  const seen = progressSeen.get(task.id)
  if (!seen || seen.mark !== mark) {
    progressSeen.set(task.id, { mark, at: now })
    if (progressSeen.size > 50) progressSeen.delete(progressSeen.keys().next().value)
    return 0
  }
  return now - seen.at
}

export function taskProgress(task) {
  const p = task?.progress
  if (!p || typeof p.done !== 'number' || typeof p.total !== 'number' || p.total <= 0) return null
  return Math.min(1, p.done / p.total)
}

/** 模型那一行的状态：{ tone, text, since?, slow? }。 */
export function modelState(agent) {
  const m = agent.model ?? {}
  const now = serverNow()
  if (m.state === 'outage') return { tone: 'bad', text: _('API outage') }
  if (m.state === 'thinking') {
    const since = m.since
    const slow = typeof since === 'number' && now - since > SLOW_STEP_MS
    return {
      tone: slow ? 'warn' : 'think',
      text: m.step !== undefined ? _('Thinking (step {{step}})', { step: m.step }) : _('Thinking now'),
      since,
      slow,
      ...(slow ? { hint: _('This step has been thinking for over {{seconds}} seconds, longer than usual: the API may be slow, or it may be stuck (the API times out after 120 seconds by default).', { seconds: SLOW_STEP_MS / 1000 }) } : {}),
    }
  }
  if (m.state === 'tools') return { tone: 'tools', text: m.step !== undefined ? _('Running the tools of step {{step}}', { step: m.step }) : _('Running tools') }
  if (!m.provider && !m.model && state.overview && !state.overview.provider) return { tone: 'bad', text: _('No model set up') }
  // 干活线这会儿没在想，可它开的任务、例程还在跑：一结束它自己会被叫醒接着做
  if (agent.routine) return { tone: 'routine', text: _('Waiting for the routine to finish'), hint: _('Not thinking right now; when the routine ends, it is woken by itself and carries on.') }
  if ((agent.ownTasks ?? []).length > 0) return { tone: 'body', text: _('Waiting for tasks to finish'), hint: _('Not thinking right now; when the tasks it started ({{tasks}}) end, it is woken by itself and carries on.', { tasks: agent.ownTasks.join(_(', ')) }) }
  return { tone: 'idle', text: _('Idle') }
}

function stateChip(s) {
  const attrs = { class: `state ${s.tone}`, title: s.hint ?? '' }
  if (s.since !== undefined) {
    attrs['data-since'] = s.since
    attrs['data-label'] = s.text
  }
  return h('span', attrs, s.since !== undefined ? `${s.text} ${duration(Math.max(0, serverNow() - s.since))}` : s.text)
}

// ── 玩家卡 ──

/** 这个面板接的是哪个服务器：最上面一条，正式服是红的。还没起名字时淡淡地提一句去哪里起。 */
function envBand() {
  const env = environmentOf()
  if (!state.status) return null
  if (env.tone === 'none') {
    return h('a', { class: 'env-band none', href: '#settings/player', title: _('Name this server under “Settings → Player” (say “Test server” or “Production server”), so two open panels are never mixed up') }, _('This server has no name yet'))
  }
  return h(
    'div',
    { class: `env-band ${env.tone}`, role: 'note', 'aria-label': _('This panel is connected to: {{server}}', { server: env.name }), title: env.rules ? _('Rules here: {{rules}}', { rules: env.rules }) : _('The server this panel is connected to (change its name under “Settings → Player”)') },
    h('span', { class: 'env-dot', 'aria-hidden': 'true' }),
    h('span', { class: 'env-name', text: env.name }),
    env.rules ? h('a', { class: 'env-rules', href: '#settings/player', text: _('Rules') }) : null,
  )
}

function playerCard() {
  const o = state.overview
  const live = state.live
  const name = o?.bot?.name ?? live?.name ?? '…'
  const connected = o?.bridge?.state === 'connected'
  const { online, why } = presenceOf()
  const st = o?.bot?.status
  const where = online ? `${dimName(live?.dim ?? st?.dim)} · ${pos(live?.block ?? st?.block ?? st?.pos)}` : ''
  const toggle = !connected
    ? null
    : online
      ? button(_('Take offline'), { class: 'small quiet', title: _('Make it leave the game (its inventory and position are saved)') }, (btn) => {
          if (!confirm(_('Take {{name}} offline? The task it is doing will be interrupted.', { name }))) return
          act(btn, actions.despawn, _('Took it offline')).then(refresh)
        })
      : button(_('Bring online'), { class: 'small primary', title: _('Make it join the game') }, (btn) => act(btn, actions.spawn, _('Brought it online')).then(refresh))
  return h(
    'div',
    { class: 'pcard' },
    playerHead(name, 5),
    h(
      'div',
      { class: 'pcard-info' },
      h('div', { class: 'pcard-name' }, h('span', { text: name }), toggle),
      h(
        'div',
        { class: 'pcard-state' },
        !o
          ? h('span', { class: 'muted', text: state.error ? _('Cannot reach the brain') : '…' })
          : !connected
            ? h('span', { class: 'state bad', text: o.bridge?.state === 'unconfigured' ? _('Game not configured yet') : o.bridge?.state === 'connecting' ? _('Connecting to the game') : _('Game not connected') })
            : online
              ? [h('span', { class: 'state ok', text: _('Online') }), h('span', { class: 'muted', text: where })]
              : why === 'idle'
                ? h('span', { class: 'state idle', title: _('“Automatic presence” is on: with no real players on the server and nothing on its hands, it went offline by itself when the time came. It comes back by itself when a real player joins, you send an instruction from the panel, or one of its reminders is due.'), text: _('Nobody around; went offline by itself') })
                : why === 'owner'
                  ? h('span', { class: 'state idle', title: _('You clicked “Take offline” on the panel. It does not come back by itself when someone joins; click “Bring online”.'), text: _('Offline (your choice)') })
                  : h('span', { class: 'state warn', title: _('You want it online, but it is not in the game: it may have been kicked or lost its connection. Click “Bring online” to call it back.'), text: _('Not online') }),
      ),
      !online && why === 'idle' ? h('div', { class: 'pcard-note', text: _('Back when someone comes') }) : null,
      online && live?.online
        ? h(
            'div',
            { class: 'pcard-vitals', title: _('Health {{health}} / {{maxHealth}}, food {{food}} / 20', { health: live.health ?? '?', maxHealth: live.maxHealth ?? 20, food: live.food ?? '?' }) },
            heartIcon(1),
            h('span', { class: live.health !== null && live.health <= 6 ? 'bad' : '', text: live.health === null ? '?' : String(Math.ceil(live.health)) }),
            foodIcon(1),
            h('span', { class: live.food !== null && live.food <= 6 ? 'bad' : '', text: live.food === null ? '?' : String(live.food) }),
            live.settings?.invulnerable ? h('span', { class: 'chip', title: _('Takes no damage, and mobs do not target it'), text: _('Invulnerable') }) : null,
          )
        : null,
    ),
  )
}

// ── 每条线的状态卡 ──

function modelPicker(agent) {
  const o = state.overview
  const choices = o?.models ?? []
  const m = agent.model ?? {}
  // 这条线现在用的：后端给了就用它的（没给 id 的按显示名对），否则是全局的那个“当前模型”
  const byLabel = choices.find((c) => c.providerLabel === m.provider && c.label === m.model)
  const current = m.providerId && m.modelId ? `${m.providerId}/${m.modelId}` : byLabel ? `${byLabel.providerId}/${byLabel.modelId}` : o?.provider ? `${o.provider.id}/${o.provider.modelId}` : ''
  const select = h('select', { class: 'model-pick', 'aria-label': _('Model used by {{line}}', { line: agentLabel(agent) }), title: _('A change takes effect from the next turn; no restart needed'), disabled: choices.length === 0 })
  if (current === '') select.append(h('option', { value: '', text: choices.length === 0 ? _('No model set up yet') : _('No model chosen yet'), selected: true }))
  for (const c of choices) select.append(h('option', { value: `${c.providerId}/${c.modelId}`, text: `${c.providerLabel} / ${c.label}`, selected: `${c.providerId}/${c.modelId}` === current }))
  select.addEventListener('change', async () => {
    const [providerId, modelId] = select.value.split('/')
    if (!providerId || !modelId) return
    const chosen = select.selectedOptions[0]?.textContent ?? ''
    await act(select, () => actions.useModel(agent.agent, providerId, modelId), _('{{line}} now uses {{model}}, from the next turn', { line: agentLabel(agent), model: chosen }))
    select.blur()
    refresh()
  })
  return select
}

/** 上一个例程怎么结束的：接在句子中间，小写。 */
const LAST_RUN_STATES = { done: _('finished'), failed: _('stopped on an error'), stopped: _('was stopped'), limit: _('stopped at the limit') }
/** 会跳的“在跑 12 秒”“在等回答 3 分 05 秒”“已经 2 分 10 秒”：data-label 是前面那半，tickClocks 每秒接上时长。 */
const RUNNING_FOR = _('Running for')
const WAITING_FOR_ANSWER = _('Waiting for an answer')
const LOST_FOR = _('for')

function routineRow(agent) {
  const r = agent.routine
  if (!r) {
    const last = agent.lastRoutine
    return h('div', { class: 'lane-row' }, h('span', { class: 'lane-name', text: _('Routine') }), h('span', { class: 'lane-main muted', text: last ? _('None running (last: {{id}}, {{status}})', { id: last.id, status: LAST_RUN_STATES[last.status] ?? last.status }) : _('None running') }))
  }
  const now = serverNow()
  const over = typeof r.limitMs === 'number' && now - r.startedAt > r.limitMs * 0.9
  return h(
    'div',
    { class: 'lane-row active' },
    h('span', { class: 'lane-name', text: _('Routine') }),
    h(
      'div',
      { class: 'lane-main' },
      h('div', { class: 'lane-line' }, h('span', { class: 'mono', text: r.id }), h('span', { class: 'lane-title', title: r.name, text: r.name || _('(no name)') })),
      h(
        'div',
        { class: 'lane-sub' },
        h('span', { class: `state ${over ? 'warn' : 'routine'}`, 'data-since': r.startedAt, 'data-label': RUNNING_FOR, text: `${RUNNING_FOR} ${duration(Math.max(0, now - r.startedAt))}` }),
        h('span', { class: 'muted', text: [r.calls === 1 ? _('1 call') : _('{{n}} calls', { n: num(r.calls) }), r.errors > 0 ? (r.errors === 1 ? _('1 failed') : _('{{n}} failed', { n: r.errors })) : null].filter(Boolean).join(' · ') }),
      ),
    ),
    button(_('Stop routine'), { class: 'small danger', title: _('Stop this routine; the task it is doing is canceled too, and the model is woken to see the result') }, (btn) => act(btn, actions.stopRoutine, _('Routine stopped')).then(refresh)),
  )
}

function bodyRow(agent) {
  const body = agent.body ?? {}
  const task = body.task
  const queue = body.queue ?? []
  if (!task) {
    return h(
      'div',
      { class: 'lane-row' },
      h('span', { class: 'lane-name', text: _('Body') }),
      h('span', { class: 'lane-main muted', text: body.error ? _('Cannot see it ({{error}})', { error: body.error }) : queue.length > 0 ? (queue.length === 1 ? _('1 task queued') : _('{{n}} tasks queued', { n: queue.length })) : _('No tasks') }),
      queue.length > 0 ? button(_('Cancel'), { class: 'small danger' }, (btn) => act(btn, () => actions.cancelTask(), _('Canceled')).then(refresh)) : null,
    )
  }
  const ratio = taskProgress(task)
  const stale = taskStaleMs(task)
  const p = task.progress
  return h(
    'div',
    { class: 'lane-row active' },
    h('span', { class: 'lane-name', text: _('Body') }),
    h(
      'div',
      { class: 'lane-main' },
      h('div', { class: 'lane-line' }, h('span', { class: 'lane-title', text: taskName(task.type) }), p && typeof p.done === 'number' && typeof p.total === 'number' && p.total > 0 ? h('span', { class: 'mono muted', text: `${p.done}/${p.total}` }) : null),
      progressBar(ratio, stale > STALE_TASK_MS ? 'warn' : 'body'),
      h(
        'div',
        { class: 'lane-sub' },
        stale > STALE_TASK_MS ? h('span', { class: 'state warn', title: _('The task has made no progress for {{time}} (the body keeps reporting the same number); it may be stuck. You can cancel it.', { time: duration(stale) }), text: _('No progress for {{time}}', { time: duration(stale) }) }) : p?.phase ? h('span', { class: 'muted', text: p.phase }) : null,
        queue.length > 0 ? h('span', { class: 'muted', text: queue.length === 1 ? _('1 more queued') : _('{{n}} more queued', { n: queue.length }) }) : null,
      ),
    ),
    button(_('Cancel'), { class: 'small danger', title: _('Cancel this task (queued ones stay)') }, (btn) => act(btn, () => actions.cancelTask(task.id), _('Canceled')).then(refresh)),
  )
}

/** 干活线提了问、还没人带话回答：整件事就停在这里，要显眼。 */
function waitingRow(agent) {
  const w = agent.waitingAnswer
  if (!w) return null
  return h(
    'div',
    { class: 'waiting', role: 'status' },
    h('div', { class: 'waiting-head' }, h('span', { class: 'state warn', 'data-since': w.since, 'data-label': WAITING_FOR_ANSWER, text: `${WAITING_FOR_ANSWER} ${duration(Math.max(0, serverNow() - w.since))}` })),
    h('div', { class: 'waiting-text', text: w.text }),
    h('div', { class: 'hint' }, ...withLink(_('Reply on the {{page}} and the talk line passes it on.', { page: LINK }), h('a', { href: '#chat', text: _('Chat page') }))),
  )
}

function lineCard(agent, ownsBody, alone) {
  const s = modelState(agent)
  const m = agent.model ?? {}
  const turn = agent.turn
  const extra = []
  if (m.state === 'outage' && m.outage) {
    const retry = clock(m.outage.nextRetryAt)
    extra.push(h('div', { class: 'lane-note bad', text: m.outage.failures === 1 ? _('Failed once; retrying at {{time}}', { time: retry }) : _('Failed {{n}} times in a row; retrying at {{time}}', { n: m.outage.failures, time: retry }) }))
  } else if (turn) {
    const closing = closingNow(turn)
    const text = [_('Turn {{turn}}', { turn: turn.id }), turn.maxSteps ? _('{{steps}}/{{max}} steps', { steps: turn.steps ?? 0, max: turn.maxSteps }) : null, closing ? _('at the limit, wrapping up') : null, turn.about].filter(Boolean).join(' · ')
    extra.push(h('div', { class: 'lane-note muted', title: closing ? CLOSING_HINT : (turn.about ?? ''), text }))
  }
  if (agent.pending > 0) extra.push(h('div', { class: 'lane-note muted', text: agent.pending === 1 ? _('1 more thing is waiting for it') : _('{{n}} more things are waiting for it', { n: agent.pending }) }))
  // 对话线派出去的子思维：在想的有几个（详情在“现在”页）
  const helpers = agent.agent === 'talk' ? (state.status?.helpers?.running ?? []) : []
  if (helpers.length > 0) {
    const steps = helpers.map((r) => _('{{id}} step {{step}}', { id: r.id, step: r.steps + (r.thinkingSince !== undefined ? 1 : 0) })).join(_(', '))
    extra.push(h('a', { class: 'lane-note helper-note', href: '#now', title: helpers.map((r) => _('{{id}}: {{task}}', { id: r.id, task: r.task.split('\n', 1)[0] })).join('\n'), text: _('Helpers thinking ({{n}}): {{steps}}', { n: helpers.length, steps }) }))
  }
  return h(
    'section',
    { class: `line-card agent-${agent.agent}`, 'aria-label': agentLabel(agent) },
    h('div', { class: 'line-head' }, h('span', { class: 'line-name', title: agentHint(agent), text: alone ? _('Model') : agentLabel(agent) }), stateChip(s)),
    modelPicker(agent),
    extra,
    waitingRow(agent),
    ownsBody ? [routineRow(agent), bodyRow(agent)] : null,
  )
}

function stopAll() {
  const agents = state.status?.agents ?? []
  // 有总停止接口的后端连“正在想的那一步”也打断得了；没有的只停得了例程和任务
  const working = agents.filter((a) => a.agent !== 'talk')
  // 对话线派出去的子思维在想也算：“全部停下”连它们一起停
  const helpers = state.status?.helpers?.running?.length ?? 0
  const busy = helpers > 0 || working.some((a) => a.routine || a.body?.task || (a.body?.queue ?? []).length > 0 || (state.status?.source === 'status' && (a.model?.state === 'thinking' || a.model?.state === 'tools')))
  return button(
    _('Stop everything'),
    {
      class: `stop-all${busy ? ' armed' : ''}`,
      disabled: !busy,
      title: busy ? _('Stop everything: interrupt the step the work line is thinking about, stop the routine, cancel every task the body is doing or has queued, and stop the helpers that are thinking (what they have worked out is still handed back to the talk line)') : _('Nothing is running right now'),
    },
    (btn) =>
      act(btn, actions.stopAll).then((res) => {
        if (!res) return
        const did = [
          res.turn ? _('interrupted the step it was thinking about') : '',
          res.routine ? (typeof res.routine === 'string' && res.routine !== '例程' ? _('stopped routine {{id}}', { id: res.routine }) : _('stopped the routine')) : '',
          res.tasks > 0 ? (res.tasks === 1 ? _('canceled 1 task') : _('canceled {{n}} tasks', { n: res.tasks })) : '',
          res.helpers > 0 ? (res.helpers === 1 ? _('stopped 1 helper') : _('stopped {{n}} helpers', { n: res.helpers })) : '',
        ].filter(Boolean)
        toast(did.length > 0 ? _('Stopped: {{what}}', { what: did.reduce((earlier, next) => _('{{earlier}}, {{next}}', { earlier, next })) }) : _('Nothing to stop'))
        refresh()
      }),
  )
}

function foot() {
  const o = state.overview
  if (!o) return h('div', { class: 'side-foot muted', text: state.error ?? '' })
  const b = o.bridge ?? {}
  const u = o.usage?.today
  const limit = o.usage?.dailyTokenLimit ?? 0
  const used = u ? u.inputTokens + u.outputTokens : 0
  const bridgeText = b.state === 'connected' ? _('Connected') : b.state === 'connecting' ? _('Connecting now') : b.state === 'unconfigured' ? _('Not configured yet') : _('Not connected')
  const usage = u ? { calls: num(u.calls), input: num(u.inputTokens), cached: num(u.cacheReadTokens ?? 0), output: num(u.outputTokens), limit: num(limit) } : undefined
  return h(
    'div',
    { class: 'side-foot' },
    h('div', { class: 'foot-row', title: b.lastError && b.state !== 'connected' ? b.lastError : (b.address ?? '') }, h('span', { class: 'muted', text: _('Game') }), h('span', { class: `state ${b.state === 'connected' ? 'ok' : b.state === 'connecting' ? 'warn' : 'bad'}`, text: bridgeText }), o.server?.tps !== undefined && o.server?.tps !== null ? h('span', { class: 'muted', text: `TPS ${o.server.tps}` }) : null),
    u
      ? h(
          'div',
          {
            class: 'foot-row',
            title:
              limit > 0
                ? _('Model calls today: {{calls}}; input {{input}} tokens (cached {{cached}}), output {{output}}; daily limit {{limit}}', usage)
                : _('Model calls today: {{calls}}; input {{input}} tokens (cached {{cached}}), output {{output}}', usage),
          },
          h('span', { class: 'muted', text: _('Used today') }),
          h('span', { text: [u.calls === 1 ? _('1 call') : _('{{n}} calls', { n: num(u.calls) }), _('{{n}} tokens', { n: compact(used) })].join(' · ') }),
          limit > 0 ? h('span', { class: used > limit * 0.9 ? 'bad' : 'muted', text: `/ ${compact(limit)}` }) : null,
        )
      : null,
  )
}

/** 问不到大脑了：下面留着的是断开前的样子，要说清楚，不能让人以为它还在干。 */
function lostBanner() {
  return h(
    'div',
    { class: 'lost', role: 'alert' },
    h('strong', { text: _('Cannot reach the brain process') }),
    h('span', { 'data-since': state.lostAt, 'data-label': LOST_FOR, text: `${LOST_FOR} ${duration(Math.max(0, serverNow() - state.lostAt))}` }),
    h('p', { text: _('It may not be running, or the network between this computer and it is down. Below is how things looked just before the connection dropped; it recovers by itself once reconnected.') }),
  )
}

/** 重画状态区。root 是放玩家卡和各条线的那个容器；footRoot 是侧栏最下面那块。 */
export function renderSide(root, footRoot) {
  const agents = state.status?.agents ?? []
  const owner = bodyAgent(state.status)
  // 正在挑模型的时候不重画，免得下拉被换掉
  if (root.contains(document.activeElement) && document.activeElement?.tagName === 'SELECT') return
  put(
    root,
    envBand(),
    state.lostAt !== null ? lostBanner() : null,
    playerCard(),
    h('div', { class: 'lines-head' }, h('span', { class: 'side-label', text: agents.length > 1 ? _('Both lines') : _('What it is doing') }), stopAll()),
    ...(agents.length === 0 ? [h('p', { class: 'muted pad', text: state.error ? _('Cannot reach the brain process: {{error}}', { error: state.error }) : _('Asking the brain…') })] : agents.map((a) => lineCard(a, a === owner, agents.length === 1))),
  )
  put(footRoot, foot())
}
