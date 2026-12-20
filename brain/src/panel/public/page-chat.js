// “对话”页：左边是说了什么（玩家的话、它的话、你在面板上说的），右边是干活的那一层（一轮 → 模型的每一步 → 每个工具）。
// 两边一行行对齐，从上到下是时间顺序；最新的在最下面。往上翻到头自动取更早的；不在底部时有“回到最新”。
// 上面那排选“看多少”：只看对话 / 加上模型的决策 / 全部（再加上游戏事件和说明）。底下的输入框直接跟它说话。

import { _ } from './i18n.js'
import { actions, state } from './data.js'
import { LEVEL } from './logmodel.js'
import { entryCount, getTimeline, lastId, loadOlder, logState } from './logstore.js'
import { createLogView } from './logview.js'
import { act, bus, button, h, put, segmented } from './ui.js'

const LEVEL_KEY = 'aiplayer.chat.level'

let root = null
let view = null
let scroller = null
let unsubscribe = []
let pinned = true
/** 离开底部时最新的那条是哪一条；之后来了更新的，“回到最新”上写一声。 */
let seenUpTo = 0

const savedLevel = () => {
  const v = Number(localStorage.getItem(LEVEL_KEY))
  return v === LEVEL.talk || v === LEVEL.work || v === LEVEL.all ? v : LEVEL.work
}

const atBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60

function toBottom() {
  scroller.scrollTop = scroller.scrollHeight
  pinned = true
  seenUpTo = lastId()
  paintJump()
}

function paintJump() {
  const jump = root.querySelector('.jump')
  jump.hidden = pinned
  jump.textContent = lastId() > seenUpTo ? _('Back to latest (new entries)') : _('Back to latest')
}

function paintState() {
  const el = root.querySelector('.stream-state')
  const text = { connecting: _('Connecting…'), live: _('Updating live'), retrying: _('Live updates dropped, reconnecting…'), off: '' }[logState.stream] ?? ''
  el.textContent = text
  el.className = `stream-state ${logState.stream === 'retrying' ? 'bad' : 'muted'}`
  const top = root.querySelector('.older')
  if (logState.loadingOlder) put(top, h('span', { class: 'muted', text: _('Loading earlier entries…') }))
  else if (logState.olderError) put(top, h('span', { class: 'bad', text: _('Could not load earlier entries: {{error}}', { error: logState.olderError }) }), button(_('Try again'), { class: 'small' }, older))
  else if (logState.canPage === false) put(top, h('span', { class: 'muted', text: _('This is the earliest entry the brain keeps in memory; this version of the brain cannot page back through the log files.') }))
  else if (logState.more === false) put(top, h('span', { class: 'muted', text: _("That's the start: older entries have expired and been deleted (they are kept for 14 days).") }))
  else if (entryCount() > 0) put(top, button(_('Show earlier'), { class: 'small quiet' }, older))
  else put(top)
}

async function older() {
  const before = scroller.scrollHeight
  const added = await loadOlder()
  if (added > 0) {
    // 等这一批画上去，再把视口挪回原来看的那一条上
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        scroller.scrollTop += scroller.scrollHeight - before
      }),
    )
  }
}

function update() {
  if (!root || root.hidden) return
  const stick = pinned
  const top = scroller.scrollTop
  view.update(getTimeline())
  if (stick) scroller.scrollTop = scroller.scrollHeight
  else scroller.scrollTop = top
  root.querySelector('.log-empty').hidden = entryCount() > 0
  paintState()
}

async function send(form) {
  const input = form.querySelector('textarea')
  const text = input.value.trim()
  if (!text) return
  const ok = await act(form.querySelector('button[type="submit"]'), () => actions.command(text))
  if (ok) {
    input.value = ''
    toBottom()
  }
  input.focus()
}

function build(el) {
  const level = savedLevel()
  const filter = segmented(
    [
      { value: LEVEL.talk, label: _('Talk only'), title: _('What players said, what it said, and what you said on the panel') },
      { value: LEVEL.work, label: _("Plus the model's decisions"), title: _('Adds every turn: each model step, the tools it called, runs of the programs it wrote, and errors') },
      { value: LEVEL.all, label: _('Everything'), title: _('Adds game events (system messages, tasks starting…) and all the notes') },
    ],
    level,
    (next) => {
      localStorage.setItem(LEVEL_KEY, String(next))
      const stick = pinned
      root.classList.toggle('talk-only', next === LEVEL.talk)
      view.setLevel(next)
      if (stick) toBottom()
    },
    _('How much to show'),
  )
  const timelineEl = h('div', { 'aria-live': 'polite' })
  scroller = h('div', { class: 'log-scroll', tabIndex: 0, 'aria-label': _('Conversation and activity log') }, h('div', { class: 'older' }), timelineEl, h('div', { class: 'log-empty', hidden: true }, h('p', { class: 'empty-title', text: _('Nothing logged yet') }), h('p', { class: 'hint', text: _('Say something to it below, or call its name in the game.') })))
  const input = h('textarea', { rows: 2, maxLength: 2000, placeholder: _('Talk to it directly as the owner. Enter sends, Shift+Enter starts a new line'), 'aria-label': _('Give it an instruction') })
  const form = h('form', { class: 'composer' }, input, h('button', { type: 'submit', class: 'primary', text: _('Send') }))
  form.addEventListener('submit', (ev) => {
    ev.preventDefault()
    send(form)
  })
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault()
      send(form)
    }
  })
  const lanes = h('div', { class: 'lane-heads', 'aria-hidden': 'true' }, h('span', { class: 'lane-head talk', text: _('What was said') }), h('span', { class: 'lane-head work', text: _('What was done') }))
  el.append(
    h('div', { class: 'chat-bar' }, filter.el, h('span', { class: 'stream-state muted' }), h('span', { class: 'spacer' }), button(_('Collapse all'), { class: 'small quiet', title: _('Collapse every turn that is open') }, () => collapseAll())),
    lanes,
    h('div', { class: 'log-wrap' }, scroller, button(_('Back to latest'), { class: 'jump', hidden: true }, toBottom)),
    form,
    h('p', { class: 'hint composer-hint', text: _('Only it sees what you send here; it does not show up in the game chat. Its words are above, each marked with where it said them: public chat (everyone in the game sees it), whisper → someone, or panel only (only you see it).') }),
  )
  el.classList.toggle('talk-only', level === LEVEL.talk)
  view = createLogView(timelineEl, {
    level,
    onPaint: () => {
      if (pinned) seenUpTo = lastId()
      paintJump()
    },
  })
  scroller.addEventListener('scroll', () => {
    pinned = atBottom()
    if (pinned) seenUpTo = lastId()
    paintJump()
    // 翻到顶：自己去取更早的
    if (scroller.scrollTop < 40 && logState.more !== false && logState.canPage !== false && !logState.loadingOlder && entryCount() > 0) older()
  })
}

function collapseAll() {
  for (const head of root.querySelectorAll('.turn-head[aria-expanded="true"]')) head.click()
}

export function enter(el) {
  root = el
  // 同一页里换一块也会再进来一次：先把上一次接的通知退掉
  for (const off of unsubscribe) off()
  unsubscribe = []
  if (el.childElementCount === 0) build(el)
  unsubscribe = [bus.on('log', update), bus.on('log-stream', paintState), bus.on('status', () => view.repaint()), bus.on('names', () => view.repaint())]
  pinned = true
  update()
  toBottom()
  if (state.overview) el.querySelector('textarea').placeholder = _('Talk to {{name}} directly as the owner. Enter sends, Shift+Enter starts a new line', { name: state.overview.bot?.name ?? _('it') })
}

export function leave() {
  for (const off of unsubscribe) off()
  unsubscribe = []
}
