// “现在”页的一块：对话线派出去的子思维。在想的（任务、第几步、多久，可停）和最近结束的（怎么结束的、交回的话），
// 点“看过程”展开它的每一步：写的字、调的工具（参数读得懂的一句，点开是参数和结果全文）、最后交回的话。
// 数据：/api/status 的 helpers（列表，不带过程，一秒一次）；展开的那一个取 /api/helpers/view?id=（在想的，它多走一步就再取一次）。

import { _ } from './i18n.js'
import { actions, refresh, serverNow, state } from './data.js'
import { describeArgs } from './logmodel.js'
import { itemName } from './names.js'
import { act, api, badge, button, compact, duration, h, put, when } from './ui.js'

/** 结束的几种：给人看的词和颜色。 */
export const HELPER_ENDS = {
  running: [_('Thinking'), 'live'],
  done: [_('Finished thinking'), 'ok'],
  limit: [_('Reached the step limit'), 'warn'],
  stopped: [_('Was stopped'), 'warn'],
  failed: [_('Stopped on an error'), 'bad'],
  context: [_('Stopped: the context grew too long'), 'bad'],
  budget: [_("Stopped: today's usage limit was reached"), 'bad'],
  interrupted: [_('The brain restarted before it finished'), 'warn'],
}

/** 展开着的那几个：id → { record, error, rev }。rev 是取它时的步数和状态，变了再取。 */
const open = new Map()
let rerender = () => {}

const firstLine = (text, max = 80) => {
  const line = String(text ?? '').split('\n', 1)[0]
  return line.length > max ? `${line.slice(0, max)}…` : line
}

function revOf(summary) {
  return `${summary.status}:${summary.steps}:${summary.thinkingSince ?? ''}:${summary.lastTool ?? ''}`
}

async function load(id, rev) {
  try {
    const record = await api('GET', `/helpers/view?id=${encodeURIComponent(id)}`)
    if (open.has(id)) open.set(id, { record, rev })
  } catch (e) {
    if (open.has(id)) open.set(id, { error: e.message, rev })
  }
  rerender()
}

function toggle(summary) {
  if (open.has(summary.id)) open.delete(summary.id)
  else {
    open.set(summary.id, { rev: revOf(summary) })
    void load(summary.id, revOf(summary))
  }
  rerender()
}

/** 一步里调的一个工具：收着是一行（名字、读得懂的参数、结果的头一行），点开是参数和结果全文。 */
function callRow(c) {
  const args = describeArgs(c.input, itemName) ?? c.input
  const head = h(
    'summary',
    { class: `now-tool${c.isError ? ' is-error' : ''}` },
    h('span', { class: 'feed-tool', text: c.name }),
    h('span', { class: 'now-tool-args', text: args }),
    h('span', { class: 'now-tool-result', text: c.result === undefined ? _('(not back yet)') : `→ ${firstLine(c.result, 160)}` }),
  )
  return h('details', { class: 'fold helper-call' }, head, h('pre', { class: 'code', text: _('Arguments: {{args}}', { args: c.input }) }), c.result !== undefined ? h('pre', { class: `code${c.isError ? ' bad' : ''}`, text: c.result }) : null)
}

function stepBlock(step) {
  const bits = []
  if (typeof step.ms === 'number') bits.push(duration(step.ms))
  if (typeof step.inputTokens === 'number') bits.push(_('in {{input}} / out {{output}}', { input: compact(step.inputTokens), output: compact(step.outputTokens ?? 0) }))
  return h(
    'div',
    { class: `helper-step${step.error ? ' failed' : ''}` },
    h(
      'div',
      { class: 'step-head' },
      h('span', { class: 'step-n', text: _('Step {{n}}', { n: step.n }) }),
      step.final ? h('span', { class: 'chip warn', title: _('It reached the step limit: this step cannot call tools and writes what it hands back'), text: _('Last step') }) : null,
      typeof step.ms !== 'number' && !step.error ? h('span', { class: 'thinking', text: _('Thinking…') }) : null,
      ...bits.map((b) => h('span', { class: 'muted', text: b })),
      step.error ? h('span', { class: 'bad', text: step.error }) : null,
    ),
    step.text ? h('div', { class: 'model-text' }, h('span', { class: 'label', text: _('It wrote') }), h('span', { text: step.text })) : null,
    (step.calls ?? []).map(callRow),
  )
}

/** 展开的那一个：任务全文、每一步、交回的话。 */
function processBox(summary) {
  const got = open.get(summary.id)
  if (!got?.record && !got?.error) return h('div', { class: 'helper-process muted', text: _('Loading…') })
  if (got.error) return h('div', { class: 'helper-process bad', text: _('Could not load it: {{error}}', { error: got.error }) })
  const r = got.record
  return h(
    'div',
    { class: 'helper-process' },
    h('div', { class: 'now-row' }, h('span', { class: 'now-key', text: _('Task') }), h('div', { class: 'now-val helper-task', text: r.task })),
    r.model ? h('div', { class: 'now-row' }, h('span', { class: 'now-key', text: _('Model') }), h('span', { class: 'now-val muted', text: r.model })) : null,
    r.transcript.length === 0 ? h('p', { class: 'muted', text: r.status === 'running' ? _('It has not finished its first step yet.') : _('It did not complete a single step.') }) : r.transcript.map(stepBlock),
    r.note ? h('div', { class: 'now-row' }, h('span', { class: 'now-key', text: _('How it ended') }), h('span', { class: 'now-val', text: r.note })) : null,
    r.status !== 'running' ? h('div', { class: 'helper-final' }, h('div', { class: 'now-key', text: _('Handed back to the talk line') }), r.final ? h('div', { class: 'helper-final-text', text: r.final }) : h('p', { class: 'muted', text: _('It left no message.') })) : null,
    h('p', { class: 'hint', text: _('Every step is also on the Chat page (marked "Helper {{id}}").', { id: r.id }) }),
  )
}

function runningRow(r) {
  const now = serverNow()
  const opened = open.has(r.id)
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
  const since = _('{{doing}} · for', { doing })
  return h(
    'li',
    { class: 'helper-row' },
    h(
      'div',
      { class: 'helper-line' },
      h('span', { class: 'mono helper-id', text: r.id }),
      h('span', { class: 'helper-what', title: r.task, text: firstLine(r.task) }),
      button(opened ? _('Hide') : _('Show steps'), { class: 'small', 'aria-expanded': String(opened) }, () => toggle(r)),
      button(_('Stop'), { class: 'small danger', title: _('Stop it: what it has worked out so far is still handed back to the talk line, noting that you stopped it') }, (btn) => act(btn, () => actions.stopHelper(r.id), _('Told {{id}} to stop', { id: r.id })).then(refresh)),
    ),
    h(
      'div',
      { class: 'helper-sub' },
      h('span', { class: 'state think', 'data-since': r.startedAt, 'data-label': since, text: `${since} ${duration(Math.max(0, now - r.startedAt))}` }),
      h('span', { class: 'muted', text: r.maxSteps === 1 ? _('At most 1 step') : _('At most {{n}} steps', { n: r.maxSteps }) }),
    ),
    opened ? processBox(r) : null,
  )
}

function endedRow(r) {
  const [word, tone] = HELPER_ENDS[r.status] ?? [r.status, '']
  const opened = open.has(r.id)
  const spent = r.endedAt !== undefined ? duration(Math.max(0, r.endedAt - r.startedAt)) : ''
  return h(
    'li',
    { class: 'helper-row' },
    h(
      'div',
      { class: 'helper-line' },
      h('span', { class: 'mono helper-id', text: r.id }),
      badge(word, tone),
      h('span', { class: 'helper-what', title: r.task, text: firstLine(r.task) }),
      button(opened ? _('Hide') : _('Show steps'), { class: 'small', 'aria-expanded': String(opened) }, () => toggle(r)),
    ),
    h(
      'div',
      { class: 'helper-sub' },
      h('span', { class: 'helper-result', title: r.final ?? '', text: r.final ? `→ ${firstLine(r.final, 120)}` : _('(left no message)') }),
      h('span', { class: 'muted', text: [r.steps === 1 ? _('1 step') : _('{{n}} steps', { n: r.steps }), spent, r.endedAt ? when(r.endedAt) : ''].filter(Boolean).join(' · ') }),
    ),
    opened ? processBox(r) : null,
  )
}

/** 子思维用的模型：主人单独选的，或者“和对话线一样”。 */
function modelText(helpers) {
  const m = helpers.model
  if (!m) return _('No model available yet')
  return m.own ? `${m.provider} / ${m.model}` : _('Same as the talk line ({{provider}} / {{model}})', { provider: m.provider, model: m.model })
}

/** 画这一块。helpers 是 /api/status 的 helpers；没有（老的后端）就什么都不画。 */
export function renderHelpers(el, onChange) {
  rerender = onChange
  const helpers = state.status?.helpers
  if (!helpers) return put(el)
  const running = helpers.running ?? []
  const recent = helpers.recent ?? []
  // 展开着的在想的那个多走了一步：再取一次它的过程
  for (const r of running) {
    const got = open.get(r.id)
    if (got && got.rev !== revOf(r) && got.record) {
      open.set(r.id, { ...got, rev: revOf(r) })
      void load(r.id, revOf(r))
    }
  }
  // 刚结束的那个：过程定稿了，也再取一次
  for (const r of recent) {
    const got = open.get(r.id)
    if (got && got.record && got.record.status === 'running') {
      open.set(r.id, { ...got, rev: revOf(r) })
      void load(r.id, revOf(r))
    }
  }
  put(
    el,
    h(
      'div',
      { class: 'card now-card helpers-card' },
      h(
        'div',
        { class: 'now-card-head' },
        h('span', { class: 'tag model', text: _('Helper') }),
        h('strong', { text: running.length > 0 ? _('{{n}} thinking', { n: running.length }) : _('None thinking') }),
        h('span', { class: 'muted', text: _('Up to {{max}} at once · up to {{steps}} steps each', { max: helpers.max, steps: helpers.maxSteps }) }),
        h('span', { class: 'spacer' }),
        h('a', { class: 'muted helper-model', href: '#settings/models', title: _('Change it under "Settings → Models"'), text: _('Model: {{model}}', { model: modelText(helpers) }) }),
      ),
      running.length > 0 ? h('ul', { class: 'plain helper-list' }, running.map(runningRow)) : null,
      recent.length > 0
        ? [h('h4', { text: _('Recently ended') }), h('ul', { class: 'plain helper-list' }, recent.map(endedRow))]
        : running.length === 0
          ? h('p', { class: 'muted', text: _('The talk line has not sent out a helper yet. When it needs to look into something that takes many steps, or to design a building, it can send part of its mind off to think; what the helper hands back wakes it up.') })
          : null,
    ),
  )
}

/** 测试和截图用：展开某一个。 */
export function openHelper(id) {
  const summary = [...(state.status?.helpers?.running ?? []), ...(state.status?.helpers?.recent ?? [])].find((r) => r.id === id)
  if (summary && !open.has(id)) toggle(summary)
}
