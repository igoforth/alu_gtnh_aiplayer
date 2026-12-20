// “现在”页：一眼看出它此刻在干什么、是不是卡住了，和游戏里的它是什么样子。
//   左边：一句话的现状；每条线的细节（模型想到第几步、例程调到哪了、身体的任务和排队的）；最近几步；最近说的话，可以直接回它一句。
//   右边：游戏里的样子——血量和饥饿、位置朝向、物品栏（和游戏里一样的格子）、开着的界面、附近的人、脚下的俯视图。

import { _ } from './i18n.js'
import { actions, agentLabel, bodyAgent, presenceOf, refresh, serverNow, state, watchLiveClosely } from './data.js'
import { foodBar, hearts, inventoryPanel, screenPanel, slotDetail } from './items.js'
import { addForm, keepFocus, todoRow, todoUi } from './todo.js'
import { renderHelpers } from './helpers.js'
import { CLOSING_HINT, closingNow, describeArgs, recentActivity } from './logmodel.js'
import { itemName } from './names.js'
import { getTimeline } from './logstore.js'
import { STALE_TASK_MS, modelState, taskProgress, taskStaleMs } from './side.js'
import { LINK, act, api, badge, bearing, bus, button, clock, compact, dimName, duration, empty, facing, gameClock, h, kv, num, pos, progressBar, put, TASK_STATES, taskName, when, withLink } from './ui.js'

let root = null
let unsubscribe = []
let workKey = ''
let liveKey = ''
let feedKey = ''
let helpersKey = ''
let picked = null
let mapTimer
let mapData = null

const RUN_STATES = { running: _('Still running'), done: _('Finished'), failed: _('Stopped on an error'), stopped: _('Stopped'), limit: _('Stopped at the limit') }

// Labels in front of a ticking duration: tickClocks (logview.js) rewrites the text as `${data-label} ${duration}`.
const FOR = _('for')
const WAITING_FOR = _('waiting for')
const RUNNING_FOR = _('Running for')
const TURN_FOR = _('This turn has run for')

/** How many steps this turn has taken, and of how many when there is a limit. */
const stepsSoFar = (steps, max) => (max ? _('{{steps}} / {{max}} steps so far', { steps, max }) : steps === 1 ? _('1 step so far') : _('{{steps}} steps so far', { steps }))

// ── 左边：它在干什么 ──
// 左边常驻的状态卡是摘要；这里只放那边放不下的：这一轮的起因和已经用的时间、上一步调了什么、等回答的全文、
// 例程的实时计数和正在等的那一步、身体任务的进度和排队。模型名、上一次调用这类不常看的收在最下面的折叠里。

/** The model API keeps failing: how many times, when it retries, the last error. */
const outageText = (o) =>
  o.failures === 1
    ? _('Failed once; retrying at {{time}}: {{error}}', { time: clock(o.nextRetryAt), error: o.lastError })
    : _('Failed {{failures}} times in a row; retrying at {{time}}: {{error}}', { failures: o.failures, time: clock(o.nextRetryAt), error: o.lastError })

/** 一句话的现状。最要紧的在前：故障 > 等回答 > 在想 > 在执行工具 > 例程 > 身体 > 空闲。 */
function headline() {
  const agents = state.status?.agents ?? []
  if (state.lostAt !== null) return { tone: 'bad', text: _('Cannot reach the brain process'), since: state.lostAt, sub: _('It may not be running. Below is the last state seen before the connection dropped; this recovers by itself once it reconnects.') }
  if (agents.length === 0) return { tone: 'idle', text: _('Asking the brain…'), sub: '' }
  const owner = bodyAgent(state.status)
  const many = agents.length > 1
  for (const a of agents) {
    const m = a.model ?? {}
    if (m.state === 'outage') return { tone: 'bad', text: many ? _('{{line}}: model API outage', { line: agentLabel(a) }) : _('Model API outage'), sub: m.outage ? outageText(m.outage) : '' }
  }
  for (const a of agents) {
    // 干活线提了问还没人回答：整件事停在这里
    if (a.waitingAnswer) return { tone: 'warn', text: _('{{line}} is waiting for an answer', { line: agentLabel(a) }), since: a.waitingAnswer.since, sub: _('It asked a question and will not go on until someone answers. The question is below.') }
  }
  for (const a of [...agents].reverse()) {
    const s = modelState(a)
    const text = many ? _('{{line}}: {{state}}', { line: agentLabel(a), state: s.text }) : s.text
    if (a.model?.state === 'thinking') return { tone: s.slow ? 'warn' : 'think', text, since: s.since, sub: s.slow ? s.hint : '' }
    if (a.model?.state === 'tools') return { tone: 'tools', text, sub: '' }
  }
  const r = owner?.routine
  if (r) return { tone: 'routine', text: _('Routine {{id}} is running in the background', { id: r.id }), since: r.startedAt, sub: r.name || '' }
  const task = owner?.body?.task
  if (task) {
    const stale = taskStaleMs(task)
    return { tone: stale > STALE_TASK_MS ? 'warn' : 'body', text: _('Body: {{task}}', { task: taskName(task.type) }), sub: stale > STALE_TASK_MS ? _('Task progress has not moved for {{duration}}; it may be stuck.', { duration: duration(stale) }) : _('The model is not thinking: the body finishes the task by itself and wakes it when done.') }
  }
  // 两条线都闲着、子思维还在想：它想完了会叫醒对话线
  const thinking = state.status?.helpers?.running ?? []
  if (thinking.length > 0) return { tone: 'think', text: thinking.length === 1 ? _('1 helper is thinking') : _('{{n}} helpers are thinking', { n: thinking.length }), since: Math.min(...thinking.map((r) => r.startedAt)), sub: _('The part of its mind the talk line sends out to look things up and think. What it hands back when done wakes the talk line.') }
  const last = agents.map((a) => a.model?.lastCall?.time).filter((t) => typeof t === 'number').sort((x, y) => y - x)[0]
  if (!state.overview?.provider && state.overview) return { tone: 'bad', text: _('No model set up yet'), sub: _('Add one in Settings → Models so it can think.') }
  // 两轮之间的那一小会儿：有事排着，它马上就开始下一轮
  const queued = agents.reduce((n, a) => n + (a.pending > 0 ? a.pending : 0), 0)
  if (queued > 0) return { tone: 'think', text: _('About to start the next turn'), sub: queued === 1 ? _('1 thing is queued for it.') : _('{{n}} things are queued for it.', { n: queued }) }
  return { tone: 'idle', text: _('Idle'), sub: last ? _('The model was last called at {{time}}.', { time: when(last) }) : _('The model has not been called yet.') }
}

/** 干活线送给对话线的几种话。 */
const REPORT_TYPES = { report: _('Report'), question: _('Question'), result: _('Note left when it stopped'), progress: _('Note left midway, still working'), trouble: _('Ran into trouble') }

function lastCallText(lc) {
  if (!lc) return _('Not called yet')
  if (lc.ok === false) return h('span', { class: 'bad', text: _('{{time}} failed ({{kind}}): {{error}}', { time: when(lc.time), kind: lc.errorKind ?? '?', error: lc.error ?? '' }) })
  const tokens = lc.cacheReadTokens
    ? _('in {{input}} (cached {{cached}}) / out {{output}}', { input: compact(lc.inputTokens), cached: compact(lc.cacheReadTokens), output: compact(lc.outputTokens) })
    : _('in {{input}} / out {{output}}', { input: compact(lc.inputTokens), output: compact(lc.outputTokens) })
  return `${when(lc.time)} · ${duration(lc.durationMs)} · ${tokens}`
}

/** 一步里调的工具，一行一个：名字、读得懂的参数、结果的头一行。 */
function toolLines(step) {
  return step.tools.map((t) =>
    h(
      'div',
      { class: `now-tool${t.isError ? ' is-error' : ''}${t.pending ? ' pending' : ''}` },
      h('span', { class: 'feed-tool', text: t.name }),
      h('span', { class: 'now-tool-args', text: describeArgs(t.argsDetail ?? t.args, itemName) ?? t.args ?? '' }),
      h('span', { class: 'now-tool-result', text: t.pending ? _('(not back yet)') : `→ ${t.result ?? ''}` }),
    ),
  )
}

/** 正在跑的一轮：起因、用了多久、上一步调了什么、现在这一步。 */
function turnCard(agent, many) {
  const turn = agent.turn
  const m = agent.model ?? {}
  const s = modelState(agent)
  const seen = getTimeline().turns.get(turn.id)
  const about = turn.about ?? seen?.trigger
  const steps = (seen?.parts ?? []).flatMap((p) => p.steps)
  const nowStep = steps.find((x) => x.n === m.step)
  const done = steps.filter((x) => x !== nowStep && x.tools.length > 0)
  const prev = done[done.length - 1]
  return h(
    'div',
    { class: 'card now-card' },
    h(
      'div',
      { class: 'now-card-head' },
      h('span', { class: `tag ${agent.agent === 'talk' ? 'talk' : 'model'}`, text: many ? agentLabel(agent) : _('Model') }),
      h('strong', { text: _('Turn {{n}}', { n: turn.id }) }),
      h('span', { class: 'muted', text: stepsSoFar(turn.steps ?? 0, turn.maxSteps) }),
      closingNow(turn) ? h('span', { class: 'chip warn', title: CLOSING_HINT, text: _('At the limit, wrapping up') }) : null,
      turn.startedAt ? h('span', { class: 'muted', 'data-since': turn.startedAt, 'data-label': TURN_FOR, text: `${TURN_FOR} ${duration(Math.max(0, serverNow() - turn.startedAt))}` }) : null,
    ),
    about ? h('div', { class: 'now-row' }, h('span', { class: 'now-key', text: _('Trigger') }), h('span', { class: 'now-val', text: about })) : null,
    prev
      ? h('div', { class: 'now-row' }, h('span', { class: 'now-key', text: prev.n !== undefined ? _('Step {{n}}', { n: prev.n }) : _('Previous step') }), h('div', { class: 'now-val' }, toolLines(prev)))
      : null,
    h(
      'div',
      { class: 'now-row' },
      h('span', { class: 'now-key', text: _('Now') }),
      h(
        'div',
        { class: 'now-val' },
        h('span', { class: `state ${s.tone}`, title: s.hint ?? '', ...(s.since !== undefined ? { 'data-since': s.since, 'data-label': s.text } : {}), text: s.since !== undefined ? `${s.text} ${duration(Math.max(0, serverNow() - s.since))}` : s.text }),
        m.state === 'tools' && nowStep ? toolLines(nowStep) : null,
      ),
    ),
    agent.pending > 0
      ? h('div', { class: 'now-row' }, h('span', { class: 'now-key', text: _('Queue') }), h('span', { class: 'now-val', text: agent.pending === 1 ? _('1 more thing is waiting for it (it sees it after this step)') : _('{{n}} more things are waiting for it (it sees them after this step)', { n: agent.pending }) }))
      : null,
  )
}

/** 干活线提了问、还没人回答。 */
function waitingCard(agent) {
  const w = agent.waitingAnswer
  return h(
    'div',
    { class: 'card now-card waiting-card', role: 'status' },
    h('div', { class: 'now-card-head' }, h('span', { class: 'tag work', text: agentLabel(agent) }), h('strong', { text: _('It is asking') }), h('span', { class: 'state warn', 'data-since': w.since, 'data-label': WAITING_FOR, text: `${WAITING_FOR} ${duration(Math.max(0, serverNow() - w.since))}` })),
    h('p', { class: 'waiting-question', text: w.text }),
    h(
      'div',
      { class: 'row' },
      button(_('Answer it'), { class: 'primary' }, () => {
        location.hash = '#chat'
        setTimeout(() => document.querySelector('.composer textarea')?.focus(), 80)
      }),
      h('span', { class: 'hint', text: _('Reply on the Chat page (or in the input box below); the talk line passes it on.') }),
    ),
  )
}

/** “withdraw_items {…}” → 工具名和读得懂的参数。 */
function waitingText(waiting) {
  const at = waiting.indexOf(' ')
  const tool = at > 0 ? waiting.slice(0, at) : waiting
  const raw = at > 0 ? waiting.slice(at + 1) : ''
  return [h('span', { class: 'feed-tool', text: tool }), h('span', { class: 'now-tool-args', text: describeArgs(raw, itemName) ?? raw })]
}

function routineCard(agent) {
  const r = agent.routine
  const now = serverNow()
  const stuck = typeof r.waitingSince === 'number' && now - r.waitingSince > STALE_TASK_MS
  return h(
    'div',
    { class: 'card now-card' },
    h(
      'div',
      { class: 'now-card-head' },
      h('span', { class: 'tag routine', text: _('Routine') }),
      h('strong', null, h('span', { class: 'mono', text: `${r.id} ` }), r.name || _('(no name)')),
      h('span', { class: 'state routine', 'data-since': r.startedAt, 'data-label': RUNNING_FOR, text: `${RUNNING_FOR} ${duration(Math.max(0, now - r.startedAt))}` }),
      typeof r.limitMs === 'number' ? h('span', { class: 'muted', text: _('Up to {{duration}}', { duration: duration(r.limitMs) }) }) : null,
      h('span', { class: 'spacer' }),
      button(_('Stop the routine'), { class: 'small danger', title: _('Stops it and cancels the task it is doing; the model is woken to see the result') }, (btn) => act(btn, actions.stopRoutine, _('Routine stopped')).then(refresh)),
    ),
    h(
      'div',
      { class: 'counters' },
      counter(num(r.calls), r.calls === 1 ? _('tool call') : _('tool calls')),
      counter(num(r.tasks), r.tasks === 1 ? _('task') : _('tasks')),
      counter(num(r.errors ?? 0), r.errors === 1 ? _('error') : _('errors'), (r.errors ?? 0) > 0 ? 'bad' : ''),
    ),
    r.waiting
      ? h(
          'div',
          { class: 'now-row' },
          h('span', { class: 'now-key', text: _('Waiting on') }),
          h('div', { class: 'now-val now-tool' }, waitingText(r.waiting), typeof r.waitingSince === 'number' ? h('span', { class: stuck ? 'state warn' : 'muted', title: stuck ? _('This step has waited a long time; it may be stuck') : '', 'data-since': r.waitingSince, 'data-label': FOR, text: `${FOR} ${duration(Math.max(0, now - r.waitingSince))}` }) : null),
        )
      : null,
    h('p', { class: 'hint' }, withLink(_("The arguments and results of every step are in this run's block on the {{link}} (open “Every step”).", { link: LINK }), h('a', { href: '#chat', text: _('Chat page') }))),
  )
}

function counter(value, label, tone = '') {
  return h('div', { class: `counter ${tone}` }, h('span', { class: 'counter-n', text: value }), h('span', { class: 'counter-label', text: label }))
}

function taskLine(t) {
  const p = t.progress
  const progress = p && typeof p.done === 'number' && typeof p.total === 'number' && p.total > 0 ? ` ${p.done}/${p.total}` : ''
  return `${taskName(t.type)}${progress}`
}

const cancelButton = (id, label = _('Cancel')) => button(label, { class: 'small danger' }, (btn) => act(btn, () => actions.cancelTask(id), id ? _('Canceled') : _('All canceled')).then(refresh))

function bodyCard(agent) {
  const body = agent.body ?? {}
  const task = body.task
  const queue = body.queue ?? []
  const stale = taskStaleMs(task)
  const p = task?.progress
  return h(
    'div',
    { class: 'card now-card' },
    h(
      'div',
      { class: 'now-card-head' },
      h('span', { class: 'tag body', text: _('Body') }),
      task ? h('strong', { text: taskLine(task) }) : h('strong', { text: queue.length === 1 ? _('1 task queued') : _('{{n}} tasks queued', { n: queue.length }) }),
      task ? h('span', { class: 'mono muted', text: `${task.type} · ${task.id}` }) : null,
      task?.startedAt ? h('span', { class: 'muted', 'data-since': task.startedAt, 'data-label': FOR, text: `${FOR} ${duration(Math.max(0, serverNow() - task.startedAt))}` }) : null,
      h('span', { class: 'spacer' }),
      cancelButton(undefined, queue.length > 0 ? _('Cancel all') : _('Cancel')),
    ),
    task ? progressBar(taskProgress(task), stale > STALE_TASK_MS ? 'warn' : 'body') : null,
    task && (stale > STALE_TASK_MS || p?.phase || p?.note)
      ? h('p', { class: stale > STALE_TASK_MS ? 'warn' : 'muted', title: stale > STALE_TASK_MS ? _('The progress the body reports has stayed at the same number') : '', text: stale > STALE_TASK_MS ? _('Task progress has not moved for {{duration}}; it may be stuck. {{phase}}', { duration: duration(stale), phase: p?.phase ?? '' }) : [p.phase, p.note].filter(Boolean).join(' · ') })
      : null,
    queue.length > 0 ? [h('h4', { text: _('Queued next ({{n}})', { n: queue.length }) }), h('ul', { class: 'plain' }, queue.map((t) => h('li', null, h('span', { class: 'grow' }, taskLine(t), h('span', { class: 'mono muted', text: `  ${t.type} · ${t.id}` })), cancelButton(t.id))))] : null,
  )
}

/** Since when the model API has kept failing, how many times, when it retries, the last error. */
const outageSince = (o) =>
  o.failures === 1
    ? _('Failed once since {{since}}; retrying at {{time}}. {{error}}', { since: when(o.since), time: clock(o.nextRetryAt), error: o.lastError })
    : _('Failed {{failures}} times in a row since {{since}}; retrying at {{time}}. {{error}}', { since: when(o.since), failures: o.failures, time: clock(o.nextRetryAt), error: o.lastError })

/** How much of its history a line remembers, and when it compacts. */
function memoryText(hist) {
  const tokens = compact(hist.estimatedTokens)
  let text = hist.turns === 1 ? _('1 turn, about {{tokens}} tokens', { tokens }) : _('{{turns}} turns, about {{tokens}} tokens', { turns: hist.turns, tokens })
  if (hist.threshold) text = _('{{memory}} (compacts at {{threshold}})', { memory: text, threshold: compact(hist.threshold) })
  if (hist.hasSummary) text = _('{{memory}}; older turns are already compacted into a summary', { memory: text })
  return text
}

/** How the last routine went: its status and end time, then what it did. */
function routineResult(last) {
  const status = RUN_STATES[last.status] ?? last.status
  const head = last.endedAt ? _('{{status}}, {{time}}', { status, time: when(last.endedAt) }) : status
  const seconds = Math.round((Number(last.waitedMs) || 0) / 100) / 10
  const facts = [
    last.calls === 1 ? _('1 tool call') : _('{{n}} tool calls', { n: num(last.calls) }),
    last.tasks === 1 ? _('1 task started') : _('{{n}} tasks started', { n: num(last.tasks) }),
    last.waits > 0 ? (last.waits === 1 ? _('waited once, {{seconds}} s in all', { seconds }) : _('waited {{n}} times, {{seconds}} s in all', { n: last.waits, seconds })) : '',
    last.errors > 0 ? (last.errors === 1 ? _('1 error') : _('{{n}} errors', { n: last.errors })) : '',
  ].filter(Boolean)
  return _('{{status}}: {{facts}}', { status: head, facts: facts.reduce((a, b) => _('{{earlier}}, {{next}}', { earlier: a, next: b })) })
}

/** 不常看的：每条线用的模型、上一次调用、记得多少；上一个例程；最近结束的任务。 */
function detailsFold(agents, owner) {
  const many = agents.length > 1
  const recent = [...(state.overview?.tasks?.recent ?? [])].sort((x, y) => (y.finishedAt ?? 0) - (x.finishedAt ?? 0)).slice(0, 6)
  const last = owner?.lastRoutine
  const el = h(
    'details',
    { class: 'card fold now-more', open: moreOpen },
    h('summary', { text: _('Models, last routine, recently finished tasks') }),
    agents.map((a) => {
      const m = a.model ?? {}
      const hist = a.history
      return [
        many ? h('h4', { text: agentLabel(a) }) : null,
        kv([
          [_('Model in use'), m.provider || m.model ? `${m.provider ?? '?'} / ${m.model ?? '?'}` : h('span', { class: 'bad', text: _('Not set up yet') })],
          [_('Last call'), lastCallText(m.lastCall)],
          m.state === 'outage' && m.outage ? [_('Outage'), h('span', { class: 'bad', text: outageSince(m.outage) })] : null,
          hist ? [_('What it remembers'), memoryText(hist)] : null,
          a.lastReport ? [_('Last sent to the talk line'), _('{{time}}, {{type}}: {{text}}', { time: when(a.lastReport.time), type: REPORT_TYPES[a.lastReport.type] ?? a.lastReport.type, text: a.lastReport.text })] : null,
        ]),
      ]
    }),
    last
      ? [
          h('h4', { text: _('Last routine') }),
          kv([
            [_('Which'), h('span', null, h('span', { class: 'mono', text: `${last.id} ` }), last.name || _('(no name)'))],
            [_('Result'), routineResult(last)],
            last.endingText || last.ending ? [_('How it ended'), last.endingText ?? last.ending] : null,
          ]),
        ]
      : null,
    recent.length > 0
      ? [
          h('h4', { text: _('Recently finished tasks') }),
          h(
            'ul',
            { class: 'plain' },
            recent.map((t) =>
              h(
                'li',
                null,
                badge(TASK_STATES[t.state] ?? t.state, t.state === 'done' ? 'ok' : t.state === 'failed' ? 'bad' : ''),
                h('span', { class: 'grow' }, taskName(t.type), h('span', { class: 'mono muted', text: `  ${t.type} · ${t.id}` }), t.error ? h('span', { class: 'bad', text: ` — ${t.error.message ? _('{{code}}: {{message}}', { code: t.error.code, message: t.error.message }) : t.error.code}` }) : null),
                t.finishedAt ? h('span', { class: 'muted', text: when(t.finishedAt) }) : null,
              ),
            ),
          ),
        ]
      : null,
  )
  el.addEventListener('toggle', () => (moreOpen = el.open))
  return el
}

let moreOpen = false

function renderWork(el) {
  const agents = state.status?.agents ?? []
  const owner = bodyAgent(state.status)
  const head = headline()
  const many = agents.length > 1
  const body = owner?.body ?? {}
  const quiet = []
  if (owner && !owner.routine) quiet.push(_('no routine running'))
  if (owner && !body.task && (body.queue ?? []).length === 0) quiet.push(body.error ? _('cannot see the body ({{error}})', { error: body.error }) : _('the body has no task'))
  const facts = quiet.join(_('; '))
  put(
    el,
    h(
      'div',
      { class: `now-head ${head.tone}` },
      h('div', { class: 'now-headline' }, h('span', { class: 'pulse', 'aria-hidden': 'true' }), h('span', { class: 'now-text', text: head.text }), head.since !== undefined ? h('span', { class: 'now-since', 'data-since': head.since, 'data-label': FOR, text: `${FOR} ${duration(Math.max(0, serverNow() - head.since))}` }) : null),
      head.sub ? h('div', { class: 'now-sub', text: head.sub }) : null,
    ),
    agents.filter((a) => a.waitingAnswer).map(waitingCard),
    agents.filter((a) => a.turn).map((a) => turnCard(a, many)),
    owner?.routine ? routineCard(owner) : null,
    owner && (body.task || (body.queue ?? []).length > 0) ? bodyCard(owner) : null,
    quiet.length > 0 && agents.length > 0 ? h('p', { class: 'now-quiet muted', text: _('{{facts}}.', { facts: facts.charAt(0).toUpperCase() + facts.slice(1) }) }) : null,
    agents.length > 0 ? detailsFold(agents, owner) : null,
  )
}

// ── 左边：工作清单上还没做完的 ──

/** 最多列几条（再多的去清单页看）。 */
const TODO_SHOWN = 8

function renderTodo(el) {
  const data = state.todo
  if (!data || !data.available) return put(el)
  const pending = (data.items ?? []).filter((i) => i.state !== 'done')
  const c = data.counts ?? {}
  keepFocus(el, () =>
    put(
      el,
      h(
        'div',
        { class: 'card now-todo' },
        h(
          'div',
          { class: 'card-head' },
          h('h3', null, _('Todo list'), h('span', { class: 'muted count-note', text: pending.length > 0 ? ` ${_('{{open}} open · {{waiting}} waiting on someone', { open: c.open ?? 0, waiting: c.waiting ?? 0 })}` : '' })),
          h('a', { class: 'more', href: '#todo', text: (c.done ?? 0) > 0 ? _('Open the todo list ({{n}} done)', { n: c.done }) : _('Open the todo list') }),
        ),
        pending.length === 0 ? h('p', { class: 'muted', text: _('Nothing to do on the todo list.') }) : h('ul', { class: 'todo-list' }, pending.slice(0, TODO_SHOWN).map((i) => todoRow(i, { compact: true }))),
        pending.length > TODO_SHOWN ? h('p', { class: 'hint' }, withLink(pending.length - TODO_SHOWN === 1 ? _('1 more: {{link}}', { link: LINK }) : _('{{n}} more: {{link}}', { n: pending.length - TODO_SHOWN, link: LINK }), h('a', { href: '#todo', text: _('see the todo list') }))) : null,
        addForm(),
      ),
    ),
  )
}

// ── 左边：最近几步、最近说的话 ──

const FEED_TAGS = { say: ['', 'say'], heard: ['', 'heard'], step: [_('Model'), 'model'], tool: ['', 'model'], run: ['', 'routine'], relay: ['', 'relay'], error: [_('Error'), 'bad'] }

function renderFeed(el) {
  const { items } = getTimeline()
  const live = new Set((state.status?.agents ?? []).map((a) => a.turn?.id ?? a.model?.turn).filter((id) => id !== undefined))
  // 在想的子思维：它那一段的编号是 h:h3
  for (const r of state.status?.helpers?.running ?? []) live.add(`h:${r.id}`)
  const rows = recentActivity(items, 14, live)
  put(el, 
    h('div', { class: 'card-head' }, h('h3', { text: _('Recent steps') }), h('a', { class: 'more', href: '#chat', text: _('See everything on the Chat page') })),
    rows.length === 0
      ? empty(_('No activity yet'), _('Say something to it, or call its name in the game.'))
      : h(
          'ol',
          { class: 'feed' },
          rows.map((r) => {
            const [label, tone] = FEED_TAGS[r.kind] ?? ['', '']
            return h(
              'li',
              { class: `feed-row k-${r.kind}${r.isError ? ' is-error' : ''}${r.pending && (r.kind !== 'tool' || live.has(r.turn)) ? ' pending' : ''}` },
              h('time', { class: 'time', text: clock(r.time) }),
              r.kind === 'tool' ? h('span', { class: 'feed-tool', text: r.label }) : h('span', { class: `tag ${tone}${r.channel ? ` at-${r.channel}` : ''}`, title: r.program ? _('The program said this for it; the model did not write it') : '', text: r.program ? _('{{label}} · said by the program', { label: label || r.label }) : label || r.label }),
              h('span', { class: 'feed-text' }, r.kind === 'tool' && r.args ? h('span', { class: 'feed-args', text: `${describeArgs(r.argsFull ?? r.args, itemName) ?? r.args.slice(0, 48)} ` }) : null, r.kind !== 'tool' ? r.text : r.pending ? (live.has(r.turn) ? _('(not back yet)') : _('(no result recorded)')) : `→ ${r.text}`),
            )
          }),
        ),
  )
}

function renderSay(el) {
  if (el.childElementCount > 0) return
  const input = h('input', { type: 'text', maxLength: 2000, placeholder: _('Say something to it (only it sees this; it stays out of the game chat)'), 'aria-label': _('Give it an instruction') })
  const send = h('button', { type: 'submit', class: 'primary', text: _('Send') })
  const form = h('form', { class: 'quick-say' }, input, send)
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const text = input.value.trim()
    if (!text) return
    const ok = await act(send, () => actions.command(text), _('Sent to it'))
    if (ok) input.value = ''
    input.focus()
  })
  el.append(form)
}

// ── 右边：游戏里的样子 ──

/** Which way it faces, and whether it is looking down or up. */
function headText(live) {
  const way = facing(live.yaw) || '?'
  if (typeof live.pitch !== 'number' || Math.abs(live.pitch) <= 30) return way
  return live.pitch > 0 ? _('{{facing}}, looking down', { facing: way }) : _('{{facing}}, looking up', { facing: way })
}

function hud(live) {
  const world = live.world
  const facts = []
  if (live.onGround === false && !live.inWater) facts.push(_('in the air'))
  if (live.inWater) facts.push(_('in water'))
  return h(
    'div',
    { class: 'hud' },
    h('div', { class: 'hud-bars' }, hearts(live.health, live.maxHealth), foodBar(live.food)),
    h(
      'div',
      { class: 'hud-facts' },
      h('span', { title: _('Health'), text: _('HP {{health}}/{{max}}', { health: live.health === null ? '?' : Math.ceil(live.health), max: live.maxHealth ?? 20 }) }),
      h('span', { title: _('Food level'), text: _('Food {{food}}/20', { food: live.food ?? '?' }) }),
      live.xpLevel !== null ? h('span', { class: 'xp', title: _('Experience level'), text: _('Level {{level}}', { level: live.xpLevel }) }) : null,
      live.settings?.invulnerable
        ? h('span', { class: 'chip', title: _('Takes no damage. Change it in Settings → Player'), text: _('Invulnerable') })
        : h('span', { class: 'chip warn', title: _('Can be hurt and can die. Change it in Settings → Player'), text: _('Can be hurt') }),
      live.settings?.hunger ? h('span', { class: 'chip warn', title: _('Its food level drops. Change it in Settings → Player'), text: _('Gets hungry') }) : null,
    ),
    kv([
      [_('Position'), h('span', null, h('span', { class: 'mono', text: pos(live.block ?? live.pos) }), ` · ${dimName(live.dim)}`)],
      [_('Facing'), `${headText(live)}${facts.length > 0 ? ` · ${facts.join(_(', '))}` : ''}`],
      world ? [_('World'), `${world.isDay === false ? _('Night') : _('Day')} ${gameClock(world.dayTime)}${world.raining ? ` · ${_('raining')}` : ''}${world.tps !== null ? ` · TPS ${world.tps}` : ''}`] : null,
    ]),
  )
}

/** How far another player is, in which direction, and how much higher or lower. */
function whereIs(p) {
  const n = p.dist < 10 ? p.dist : Math.round(p.dist)
  const far = n === 1 ? _('1 block') : _('{{n}} blocks', { n })
  const direction = bearing(p.dx, p.dz) || _('Same spot')
  if (Math.abs(p.dy ?? 0) < 3) return `${far} · ${direction}`
  return `${far} · ${p.dy > 0 ? _('{{direction}}, {{n}} up', { direction, n: p.dy }) : _('{{direction}}, {{n}} down', { direction, n: -p.dy })}`
}

function playersBlock(live) {
  const players = live.players ?? []
  return h(
    'div',
    { class: 'card near' },
    h('div', { class: 'card-head' }, h('h3', { text: _('Other players') }), h('span', { class: 'muted', text: players.length === 0 ? '' : _('{{n}} online', { n: players.length }) })),
    players.length === 0
      ? h('p', { class: 'muted', text: _('Nobody else is on the server right now.') })
      : h(
          'ul',
          { class: 'plain' },
          players.map((p) =>
            h(
              'li',
              null,
              h('span', { class: 'grow' }, p.name, p.isBot ? h('span', { class: 'chip', text: 'bot' }) : null),
              h('span', { class: 'muted', text: p.dist !== null ? whereIs(p) : live.online ? dimName(p.dim) : '' }),
            ),
          ),
        ),
  )
}

function drawMap(canvas, data) {
  const scale = Math.max(2, Math.floor(344 / Math.max(data.width, data.depth)))
  canvas.width = data.width * scale
  canvas.height = data.depth * scale
  canvas.style.width = `${canvas.width}px`
  canvas.style.height = `${canvas.height}px`
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.fillStyle = '#17191c'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  for (let z = 0; z < data.depth; z++) {
    for (let x = 0; x < data.width; x++) {
      const i = z * data.width + x
      const top = data.tops[i]
      const y = data.heights[i]
      const kind = data.palette[top]
      if (!kind || y < 0) continue
      // 和游戏里的地图一个画法：比北边那一格高的亮一点，低的暗一点
      const north = z > 0 ? data.heights[i - data.width] : y
      const shade = kind.liquid ? 1 : y > north ? 1.14 : y < north ? 0.8 : 1
      const [r, g, b] = kind.color
      ctx.fillStyle = `rgb(${Math.min(255, Math.round(r * shade))},${Math.min(255, Math.round(g * shade))},${Math.min(255, Math.round(b * shade))})`
      ctx.fillRect(x * scale, z * scale, scale, scale)
    }
  }
  const mark = (px, pz, color, size) => {
    ctx.fillStyle = '#000'
    ctx.fillRect(px - size / 2 - 1, pz - size / 2 - 1, size + 2, size + 2)
    ctx.fillStyle = color
    ctx.fillRect(px - size / 2, pz - size / 2, size, size)
  }
  ctx.font = '11px system-ui, sans-serif'
  ctx.textBaseline = 'middle'
  for (const p of data.players) {
    const px = (p.x - data.x1) * scale
    const pz = (p.z - data.z1) * scale
    mark(px, pz, p.isBot ? '#9aa4ad' : '#ffd84a', 6)
    ctx.fillStyle = 'rgba(0,0,0,0.7)'
    ctx.fillRect(px + 6, pz - 7, ctx.measureText(p.name).width + 6, 14)
    ctx.fillStyle = '#fff'
    ctx.fillText(p.name, px + 9, pz)
  }
  // 它自己：一个朝着它面对的方向的箭头
  const sx = (data.self.x - data.x1) * scale
  const sz = (data.self.z - data.z1) * scale
  ctx.save()
  ctx.translate(sx, sz)
  // yaw 0 朝南（画布的下方），90 朝西
  ctx.rotate(((data.self.yaw ?? 180) * Math.PI) / 180)
  ctx.beginPath()
  ctx.moveTo(0, 8)
  ctx.lineTo(-6, -6)
  ctx.lineTo(0, -2)
  ctx.lineTo(6, -6)
  ctx.closePath()
  ctx.fillStyle = '#fff'
  ctx.strokeStyle = '#000'
  ctx.lineWidth = 2
  ctx.stroke()
  ctx.fill()
  ctx.restore()
  canvas.dataset.scale = String(scale)
}

function mapBlock() {
  const el = h('div', { class: 'card map' })
  const paint = () => {
    const data = mapData
    const head = h('div', { class: 'card-head' }, h('h3', { text: _('Top-down map') }), h('span', { class: 'muted', text: data?.available ? _('{{width}}×{{depth}} blocks, north up', { width: data.width, depth: data.depth }) : '' }))
    if (!data) return put(el, head, h('p', { class: 'muted', text: _('Looking…') }))
    if (!data.available) return put(el, head, h('p', { class: 'muted', text: _('Cannot see: {{reason}}', { reason: data.reason }) }))
    const canvas = h('canvas', { class: 'map-canvas', role: 'img', 'aria-label': _('Top-down view of the ground around it') })
    const note = h('p', { class: 'hint map-note', text: _('The white arrow is it (pointing the way it faces); yellow dots are players. Hover to see what block is there.') })
    drawMap(canvas, data)
    canvas.addEventListener('mousemove', (ev) => {
      const scale = Number(canvas.dataset.scale)
      const rect = canvas.getBoundingClientRect()
      const x = Math.floor((ev.clientX - rect.left) / scale)
      const z = Math.floor((ev.clientY - rect.top) / scale)
      const i = z * data.width + x
      const kind = data.palette[data.tops[i]]
      note.textContent = kind
        ? `${_('{{block}} ({{x}}, {{y}}, {{z}})', { block: kind.name ?? kind.id, x: data.x1 + x, y: data.heights[i], z: data.z1 + z })}${kind.known ? '' : ` · ${_('not in the color table; the color only tells it apart')}`}`
        : _('({{x}}, {{z}}) no surface, or the chunk is not loaded', { x: data.x1 + x, z: data.z1 + z })
    })
    put(el, head, canvas, note, data.unloaded > 0 ? h('p', { class: 'hint', text: data.unloaded === 1 ? _('1 column is in an unloaded chunk and is drawn dark.') : _('{{n}} columns are in unloaded chunks and are drawn dark.', { n: data.unloaded }) }) : null)
  }
  el.paint = paint
  paint()
  return el
}

/** 俯视图那张卡在不在视口里（不在就不去问身体）。 */
let mapVisible = false
let mapSeen
let lastMapAt = 0
/** 俯视图多久重取一次。 */
const MAP_EVERY_MS = 10_000

async function pollMap() {
  if (!root || root.hidden || document.hidden || !mapVisible) return
  lastMapAt = Date.now()
  try {
    mapData = await api('GET', '/minimap')
  } catch (e) {
    if (e.status === 401) return
    mapData = { available: false, reason: e.message }
  }
  root.querySelector('.card.map')?.paint?.()
}

function renderLive(el) {
  const live = state.live
  if (!live) return put(el, h('div', { class: 'card' }, h('p', { class: 'muted', text: _('Looking at it in the game…') })))
  if (!live.online) {
    const connected = live.connected
    put(el, 
      h(
        'div',
        { class: 'card' },
        connected && presenceOf().why === 'idle'
          ? empty(
              _('Nobody around, so it went offline by itself'),
              _('Automatic presence is on: with no real players on the server and nothing on its hands, it went offline. It comes back by itself when a real player joins, you send an instruction here, or one of its reminders is due; you can also click “Bring online” now.'),
            )
          : empty(
              connected ? _('{{name}} is not online', { name: live.name }) : _('Not connected to the game'),
              connected
                ? _('It is not in the game, so its health, position and inventory cannot be seen. Click “Bring online” at the top left to bring it into the game.')
                : _('{{reason}}. Set up the connection in Settings → Game connection.', { reason: live.reason ?? '' }),
            ),
        connected
          ? h('div', { class: 'row center' }, button(_('Bring online'), { class: 'primary' }, (btn) => act(btn, actions.spawn, _('Brought it online')).then(refresh)))
          : h('div', { class: 'row center' }, h('a', { class: 'button', href: '#settings/game', text: _('Open settings') })),
      ),
      connected && (live.players ?? []).length > 0 ? playersBlock(live) : null,
    )
    return
  }
  const pickedSlot = picked ? ((live.inventory ?? []).find((s) => s.slot === picked.slot && picked.where === 'inv') ?? (live.screen?.slots ?? []).find((s) => s.slot === picked.slot && picked.where === 'screen')) : null
  const detail = h('div', { class: 'slot-detail-box' }, slotDetail(pickedSlot ?? null))
  const pick = (where) => (slot) => {
    picked = slot.slot !== undefined ? { where, slot: slot.slot } : null
    put(detail, slotDetail(slot))
  }
  let map = el.querySelector('.card.map')
  if (!map) {
    map = mapBlock()
    // 滚到看得见它的时候才去取（world.scan 一次要看两千多列），看不见就停
    mapSeen?.disconnect()
    mapSeen = new IntersectionObserver((entries) => {
      mapVisible = entries.some((e) => e.isIntersecting)
      if (mapVisible && Date.now() - lastMapAt > MAP_EVERY_MS) pollMap()
    })
    mapSeen.observe(map)
  }
  put(el, 
    h('div', { class: 'card game' }, hud(live)),
    h('div', { class: 'mc-wrap' }, inventoryPanel(live, pick('inv')), live.screen ? screenPanel(live.screen, live.looks, pick('screen')) : null, detail),
    playersBlock(live),
    map,
  )
}

// ── 进出这一页 ──

function paint(force = false) {
  if (!root || root.hidden) return
  const s = state.status
  const owner = bodyAgent(s)
  const stale = taskStaleMs(owner?.body?.task) > STALE_TASK_MS
  const slow = (s?.agents ?? []).some((a) => modelState(a).slow)
  const timeline = getTimeline()
  const turnOfNow = (s?.agents ?? []).map((a) => timeline.turns.get(a.turn?.id)?.rev ?? '')
  const nextWork = JSON.stringify([s?.agents, state.overview?.tasks?.recent, state.overview?.provider, state.error, state.lostAt, stale, slow, turnOfNow])
  if (force || nextWork !== workKey) {
    workKey = nextWork
    renderWork(root.querySelector('.now-work'))
  }
  const live = state.live
  const nextLive = JSON.stringify([live ? { ...live, time: 0 } : null, live?.online ? null : presenceOf().why])
  if (force || nextLive !== liveKey) {
    liveKey = nextLive
    renderLive(root.querySelector('.now-game'))
  }
}

/** 子思维那一块：列表变了（多走了一步、结束了）才重画，免得展开着的过程一秒重画一次。 */
function paintHelpers(force = false) {
  if (!root || root.hidden) return
  const next = JSON.stringify(state.status?.helpers ?? null)
  if (!force && next === helpersKey) return
  helpersKey = next
  renderHelpers(root.querySelector('.now-helpers'), () => paintHelpers(true))
}

function paintFeed() {
  if (!root || root.hidden) return
  const { items } = getTimeline()
  const last = items[items.length - 1]
  const next = `${items.length}:${last?.key}:${last?.rev}:${(state.status?.agents ?? []).map((a) => a.turn?.id ?? '').join(',')}`
  if (next === feedKey) return
  feedKey = next
  renderFeed(root.querySelector('.now-feed'))
}

export function enter(el) {
  root = el
  // 同一页里换一块也会再进来一次：先把上一次接的通知退掉
  for (const off of unsubscribe) off()
  unsubscribe = []
  if (el.childElementCount === 0) {
    el.append(
      h('div', { class: 'now-left' }, h('div', { class: 'now-work' }), h('div', { class: 'now-helpers' }), h('div', { class: 'now-todo-wrap' }), h('div', { class: 'card now-feed' }), h('div', { class: 'card now-say' })),
      h('div', { class: 'now-game', 'aria-label': _('In the game') }),
    )
  }
  renderSay(el.querySelector('.now-say'))
  // 这一页没有地方改一条（只能勾掉），清单变了整块重画
  todoUi.onChange = () => renderTodo(el.querySelector('.now-todo-wrap'))
  todoUi.onChange()
  workKey = liveKey = feedKey = helpersKey = ''
  paint(true)
  paintFeed()
  paintHelpers(true)
  unsubscribe = [
    bus.on('status', () => (paint(), paintFeed(), paintHelpers())),
    bus.on('overview', () => paint()),
    bus.on('live', () => paint()),
    bus.on('status-error', () => paint()),
    bus.on('log', () => (paintFeed(), paint())),
    bus.on('todo', () => todoUi.onChange()),
    bus.on('names', () => {
      feedKey = ''
      paintFeed()
      paint(true)
    }),
  ]
  watchLiveClosely(true)
  if (Date.now() - lastMapAt > MAP_EVERY_MS) pollMap()
  clearInterval(mapTimer)
  mapTimer = setInterval(pollMap, MAP_EVERY_MS)
}

export function leave() {
  for (const off of unsubscribe) off()
  unsubscribe = []
  clearInterval(mapTimer)
  watchLiveClosely(false)
}
