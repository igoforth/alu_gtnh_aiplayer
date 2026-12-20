// “知识”页：它记着的、照着做的、想对你说的。
//   记忆        它自己记的笔记（键 → 一段话），每一轮都给它看；你可以直接改
//   基地的做法  这个基地怎么做东西：你教的、它自己定的（knowledge-methods.js）
//   手册        它要干某一类活时才去翻的说明：默认的随程序发布，你可以改、可以新写，它自己也会写
//   指南        整合包带的游戏内指南，只读（knowledge-guide.js）
//   意见簿      它干活时觉得哪里有问题，自己记下的反馈；你看过、处理过可以标一下

import { _ } from './i18n.js'
import { state } from './data.js'
import { showGuide } from './knowledge-guide.js'
import { showMethods } from './knowledge-methods.js'
import { showProduction } from './knowledge-production.js'
import { act, api, badge, bus, button, dateTime, empty, field, h, kv, loadError, num, progressBar, put, subTabs, TASK_STATES, when } from './ui.js'

const TABS = [
  { id: 'memory', label: _('Memory') },
  { id: 'methods', label: _('Base methods') },
  { id: 'production', label: _('Production planning') },
  { id: 'manuals', label: _('Manuals') },
  { id: 'guide', label: _('Guide') },
  { id: 'feedback', label: _('Feedback book') },
]

let root = null
let current = 'memory'
let unsubscribe = []

const pane = (id) => root?.querySelector(`[data-tab="${id}"]`)

// ════════ 记忆 ════════

async function loadMemory() {
  const el = pane('memory')
  try {
    renderMemory(await api('GET', '/memory'))
  } catch (e) {
    if (e.status !== 401) put(el, loadError(_('Could not load the memory: {{message}}', { message: e.message }), loadMemory))
  }
}

function renderMemory(data) {
  const el = pane('memory')
  if (!el) return
  const row = (note) => {
    const key = h('input', { type: 'text', value: note?.key ?? '', maxLength: 64, placeholder: _('Key, e.g. home:base'), 'aria-label': _('Key'), spellcheck: false })
    const text = h('textarea', { rows: 2, value: note?.text ?? '', maxLength: 1000, placeholder: _('Content'), 'aria-label': _('Content') })
    const saveBtn = button(note ? _('Save') : _('Add'), { class: note ? 'small' : 'small primary' }, async () => {
      const next = await act(saveBtn, () => api('PUT', '/memory', { key: key.value, text: text.value, ...(note ? { previousKey: note.key } : {}) }), _('Saved'))
      if (next) renderMemory(next)
    })
    const delBtn = note
      ? button(_('Delete'), { class: 'small danger' }, async () => {
          if (!confirm(_('Delete the memory note "{{note}}"?', { note: note.key }))) return
          const next = await act(delBtn, () => api('DELETE', '/memory', { key: note.key }), _('Deleted'))
          if (next) renderMemory(next)
        })
      : null
    return h('div', { class: 'memo' }, h('div', { class: 'memo-key' }, key, note ? h('p', { class: 'hint', text: _('Updated {{when}}', { when: dateTime(note.updatedAt) }) }) : null), h('div', { class: 'memo-text' }, text), h('div', { class: 'memo-actions' }, saveBtn, delBtn))
  }
  const ratio = data.maxChars > 0 ? data.totalChars / data.maxChars : 0
  put(el, 
    h(
      'div',
      { class: 'stack' },
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', { text: data.notes.length === 1 ? _('It remembers 1 note') : _('It remembers {{n}} notes', { n: data.notes.length }) }), h('span', { class: ratio > 0.9 ? 'warn' : 'muted', text: _('{{used}} / {{max}} characters used', { used: num(data.totalChars), max: num(data.maxChars) }) })),
        progressBar(ratio, ratio > 0.9 ? 'warn' : ''),
        h('p', { class: 'muted', text: _('These are the notes it keeps for itself, and it sees them every turn (hence the limit on their total length, set in "Settings → Limits"). You can edit them directly too; changing a key renames the note.') }),
        data.notes.length === 0 ? empty(_('It has not noted anything yet'), _('It takes notes by itself (for example the names and uses of homes), and you can add one for it below.')) : h('div', { class: 'memos' }, data.notes.map(row)),
      ),
      h('div', { class: 'card' }, h('h2', { text: _('New note') }), h('div', { class: 'memos' }, row(null))),
    ),
  )
}

// ════════ 手册 ════════

let manualState = null
/** 正在看的手册名；正在编辑的手册名（'' 是新写一本，null 是没在编辑）。 */
let openManual = null
let editingManual = null

async function loadManuals() {
  if (editingManual !== null) return // 正在写，别把内容冲掉
  const el = pane('manuals')
  try {
    manualState = await api('GET', '/manuals')
    renderManuals()
  } catch (e) {
    if (e.status !== 401) put(el, loadError(_('Could not load the manuals: {{message}}', { message: e.message }), loadManuals))
  }
}

function manualBadge(m) {
  if (m.source === 'default') return badge(_('Default'))
  if (m.self) return badge(_('Written by it'), 'warn')
  return m.overridesDefault ? badge(_('Changed by you'), 'warn') : badge(_('Written by you'), 'ok')
}

/** 编辑一本手册。manual 为 null 是新写一本；是默认手册时，保存出来的是你的一份，默认的那份还在。 */
function manualForm(manual) {
  const limits = manualState.limits
  const isNew = manual === null
  const fixedName = !isNew && (manual.source === 'default' || manual.overridesDefault) // 默认手册的名字不能改，改了就不是盖住它了
  const name = h('input', { id: 'mf-name', type: 'text', value: manual?.name ?? '', maxLength: limits.nameMaxChars, required: true, disabled: fixedName, placeholder: _('e.g. base layout'), spellcheck: false })
  const summary = h('input', { id: 'mf-summary', type: 'text', value: manual?.summary ?? '', maxLength: limits.summaryMaxChars, required: true, placeholder: _('e.g. Read when looking for where the storage, machines and crafting tables are in the base.') })
  const body = h('textarea', { id: 'mf-body', class: 'tall', value: manual?.body ?? '', required: true, placeholder: _('The body, written for it to read. Markdown works.') })
  const counter = h('span', { class: 'muted' })
  const count = () => {
    counter.textContent = _('{{used}} / {{max}} characters', { used: num(body.value.trim().length), max: num(limits.bodyMaxChars) })
    counter.className = body.value.trim().length > limits.bodyMaxChars ? 'error' : 'muted'
  }
  body.addEventListener('input', count)
  count()
  const saveBtn = h('button', { type: 'submit', class: 'primary', text: _('Save') })
  const cancelBtn = button(_('Cancel'), {}, () => {
    editingManual = null
    renderManuals()
  })
  const form = h('form', { class: 'stack' })
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const payload = { name: name.value.trim(), summary: summary.value, body: body.value }
    // 给一本你写的手册改名：新名字存好后删掉旧的
    if (!isNew && !fixedName && manual.name !== payload.name) payload.previousName = manual.name
    const next = await act(saveBtn, () => api('PUT', '/manuals', payload), _('Saved; the next time it reads this manual it gets the new version'))
    if (next) {
      manualState = next
      editingManual = null
      openManual = next.saved?.name ?? payload.name
      renderManuals()
    }
  })
  const parts = [
    h(
      'div',
      { class: 'fields' },
      field(_('Name'), name, fixedName ? _('A default manual cannot be renamed.') : _('It reads the manual by this name. Letters, digits, Chinese characters, underscores and hyphens; no spaces.')),
      h('div', { class: 'field-wide' }, h('label', { for: 'mf-summary', text: _('When to read this manual (one sentence)') }), summary, h('p', { class: 'hint', text: _('This sentence always appears in the manual index it is given, and it decides from it whether to open this manual.') })),
    ),
    h('div', null, h('label', { for: 'mf-body', text: _('Body text') }), body, h('div', { class: 'row' }, counter)),
    !isNew && manual.source === 'default' ? h('p', { class: 'hint', text: _('This is a default manual shipped with the program. Once you save, it uses your edited copy; to switch back, click "Restore default" on this manual.') }) : null,
    !isNew && manual.default ? h('details', { class: 'fold' }, h('summary', { text: _('Show the default content') }), h('p', { class: 'muted', text: manual.default.summary }), h('pre', { class: 'manual-text', text: manual.default.body })) : null,
    h('div', { class: 'row' }, saveBtn, cancelBtn),
  ]
  form.append(...parts.filter((part) => part !== null))
  return form
}

function manualDetail(m) {
  const editing = editingManual !== null
  const editBtn = button(m.source === 'default' ? _('Modify') : _('Edit'), { class: 'small', disabled: editing }, () => {
    editingManual = m.name
    renderManuals()
  })
  // 你改过的默认手册：删掉你的那份就是恢复默认；你自己写的（和它自己写的）：删除
  const removeBtn =
    m.source === 'user'
      ? button(m.overridesDefault ? _('Restore default') : _('Delete'), { class: 'small danger', disabled: editing }, async () => {
          const question = m.overridesDefault ? _('Restore the manual "{{name}}" to the default? Your changes will be lost.', { name: m.name }) : _('Delete the manual "{{name}}"?', { name: m.name })
          if (!confirm(question)) return
          const next = await act(removeBtn, () => api('DELETE', '/manuals', { name: m.name }), m.overridesDefault ? _('Restored the default') : _('Deleted'))
          if (next) {
            manualState = next
            renderManuals()
          }
        })
      : null
  return h(
    'div',
    { class: 'card detail' },
    h('div', { class: 'provider-head' }, h('span', { class: 'name mono', text: m.name }), manualBadge(m), h('span', { class: 'spacer' }), editBtn, removeBtn),
    h('p', null, h('span', { class: 'muted', text: _('When to read: ') }), m.summary),
    h('pre', { class: 'manual-text', text: m.body }),
    h('p', { class: 'hint', text: m.body.length === 1 ? _('Body text: 1 character.') : _('Body text: {{n}} characters.', { n: num(m.body.length) }) }),
    m.default ? h('details', { class: 'fold' }, h('summary', { text: _('Show the default content (before your changes)') }), h('p', { class: 'muted', text: m.default.summary }), h('pre', { class: 'manual-text', text: m.default.body })) : null,
  )
}

function renderManuals() {
  const el = pane('manuals')
  if (!el || !manualState) return
  const list = manualState.manuals ?? []
  if (openManual === null || !list.some((m) => m.name === openManual)) openManual = list[0]?.name ?? null
  const shown = list.find((m) => m.name === openManual)
  const editing = editingManual !== null
  const addBtn = button(_('Write a new one'), { class: 'primary', disabled: editing }, () => {
    editingManual = ''
    renderManuals()
  })
  const items = list.map((m) => {
    const b = h('button', { type: 'button', class: 'pick', 'aria-current': String(m.name === openManual && editingManual !== ''), disabled: editing && editingManual !== m.name }, h('span', { class: 'pick-title' }, h('span', { class: 'mono', text: m.name }), manualBadge(m)), h('span', { class: 'pick-sub', text: m.summary }))
    b.addEventListener('click', () => {
      openManual = m.name
      renderManuals()
    })
    return h('li', null, b)
  })
  const right = editingManual === '' ? h('div', { class: 'card detail' }, h('h2', { text: _('New manual') }), manualForm(null)) : shown && editingManual === shown.name ? h('div', { class: 'card detail' }, h('h2', { text: _('Manual: {{name}}', { name: shown.name }) }), manualForm(shown)) : shown ? manualDetail(shown) : h('div', { class: 'card detail' }, empty(_('No manuals yet')))
  put(el, 
    h('div', { class: 'row' }, h('p', { class: 'muted fill', text: _('Manuals are instructions it opens only when it is about to do a certain kind of work; they are not given to the model every time, and the prompt lists only the name of each manual and its "when to read" sentence. The default manuals ship with the program. You can edit them (yours is used from then on, and you can restore the default at any time) or write new ones, such as "base layout" or "where the materials storage is"; complete methods it learns by itself are written down as manuals too.') }), addBtn),
    h('div', { class: 'split' }, h('ul', { class: 'picks', 'aria-label': _('Manuals') }, items), right),
  )
}

// ════════ 意见簿 ════════

const FEEDBACK_CATEGORY_LABELS = { missing_tool: _('Missing tool'), tool_problem: _('Tool problem'), data_or_manual: _('Data or manual problem'), cannot_do: _('Cannot do'), other: _('Other') }
const FEEDBACK_STATUS_LABELS = { new: _('Not seen'), seen: _('Seen, not handled'), handled: _('Handled') }
const FEEDBACK_STATUS_TONES = { new: 'warn', seen: '', handled: 'ok' }
/** 列表现在按什么筛、正在看哪一条。 */
const feedbackView = { category: '', status: 'open', openId: null, report: null }

const feedbackQuery = () => {
  const q = new URLSearchParams()
  if (feedbackView.category) q.set('category', feedbackView.category)
  if (feedbackView.status) q.set('status', feedbackView.status)
  const text = q.toString()
  return text ? `?${text}` : ''
}

async function loadFeedback() {
  const el = pane('feedback')
  try {
    renderFeedback(await api('GET', `/feedback${feedbackQuery()}`))
  } catch (e) {
    if (e.status !== 401) put(el, loadError(_('Could not load the feedback book: {{message}}', { message: e.message }), loadFeedback))
  }
}

async function openFeedback(id) {
  let report = await api('GET', `/feedback/view?id=${encodeURIComponent(id)}`)
  // 点开就算看过了
  if (report.status === 'new') report = (await api('POST', '/feedback/status', { id, status: 'seen' })).report
  feedbackView.openId = id
  feedbackView.report = report
  await loadFeedback()
}

/** One task in the situation a report attached: id, type, state, error. */
function taskText(t) {
  let text = t.type ? _('{{id}} ({{type}})', { id: t.id, type: t.type }) : String(t.id)
  if (t.state) text = `${text} ${TASK_STATES[t.state] ?? t.state}`
  return t.error ? _('{{task}}: {{error}}', { task: text, error: t.error }) : text
}

function feedbackDetail(r) {
  const c = r.context ?? {}
  const handled = r.status === 'handled'
  const toggle = button(handled ? _('Mark as not handled') : _('Mark as handled'), { class: handled ? '' : 'primary' }, async () => {
    const res = await act(toggle, () => api('POST', '/feedback/status', { id: r.id, status: handled ? 'seen' : 'handled' }), handled ? _('Marked as not handled') : _('Marked as handled'))
    if (!res) return
    feedbackView.report = res.report
    await loadFeedback()
  })
  const part = (title, text) => (text ? [h('h4', { text: title }), h('p', { class: 'pre', text })] : null)
  const tools = c.recentTools ?? []
  const tasks = c.tasks ?? []
  return h(
    'div',
    { class: 'card detail' },
    h('div', { class: 'row' }, h('h2', { class: 'fill', text: r.title }), toggle),
    h(
      'p',
      { class: 'muted' },
      r.count > 1
        ? _('{{id}} · {{category}} · {{status}} · first recorded {{when}}, {{n}} times in all, most recently {{last}}', { id: r.id, category: FEEDBACK_CATEGORY_LABELS[r.category] ?? r.category, status: FEEDBACK_STATUS_LABELS[r.status] ?? r.status, when: dateTime(r.time), n: r.count, last: dateTime(r.lastTime) })
        : _('{{id}} · {{category}} · {{status}} · recorded {{when}}', { id: r.id, category: FEEDBACK_CATEGORY_LABELS[r.category] ?? r.category, status: FEEDBACK_STATUS_LABELS[r.status] ?? r.status, when: dateTime(r.time) }),
    ),
    part(_('What it was trying to do'), r.goal),
    part(_('What happened'), r.problem),
    part(_('What it wishes it had'), r.wish),
    h('h4', { text: _('The situation at the time (attached by the brain automatically)') }),
    kv([
      [_('Who'), c.bot],
      [_('Versions'), _('brain {{brain}}, mod {{mod}}', { brain: c.brainVersion ?? '?', mod: c.modVersion ?? '?' })],
      [_('Turn'), c.turn === undefined ? '–' : String(c.turn)],
      [_('Related tasks'), tasks.length === 0 ? '–' : tasks.map(taskText).join(_('; '))],
    ]),
    part(_('What woke this turn'), c.instruction),
    tools.length === 0 ? null : h('details', { class: 'fold', open: true }, h('summary', { text: tools.length === 1 ? _('The last tool call before this was recorded') : _('The last {{n}} tool calls before this was recorded', { n: tools.length }) }), tools.map((t) => h('pre', { class: 'code', text: `${t.tool} ${t.input}\n→ ${t.isError ? `${_('[error]')} ` : ''}${t.result}` }))),
  )
}

function renderFeedback(data) {
  const el = pane('feedback')
  if (!el) return
  const list = data.reports ?? []
  const category = h('select', { 'aria-label': _('Filter by category') }, h('option', { value: '', text: _('All categories') }), Object.entries(FEEDBACK_CATEGORY_LABELS).map(([value, text]) => h('option', { value, text, selected: value === feedbackView.category })))
  const status = h(
    'select',
    { 'aria-label': _('Filter by status') },
    [
      ['open', _('Not handled yet')],
      ['new', _('Not seen yet')],
      ['handled', _('Already handled')],
      ['', _('All')],
    ].map(([value, text]) => h('option', { value, text, selected: value === feedbackView.status })),
  )
  category.addEventListener('change', () => {
    feedbackView.category = category.value
    loadFeedback()
  })
  status.addEventListener('change', () => {
    feedbackView.status = status.value
    loadFeedback()
  })
  // 导出的就是现在筛出来的这些，连同每条附带的现场
  const exportLink = h('a', { class: 'button', href: `/api/feedback/export${feedbackQuery()}`, download: '', text: list.length + (data.more ?? 0) === 1 ? _('Export this 1 entry') : _('Export these {{n}} entries', { n: list.length + (data.more ?? 0) }) })
  const items = list.map((r) => {
    const b = h(
      'button',
      { type: 'button', class: 'pick', 'aria-current': String(r.id === feedbackView.openId) },
      h('span', { class: 'pick-title' }, h('span', { text: r.title }), r.count > 1 ? h('span', { class: 'muted', text: `×${r.count}` }) : null),
      h('span', { class: 'pick-sub' }, badge(FEEDBACK_STATUS_LABELS[r.status] ?? r.status, FEEDBACK_STATUS_TONES[r.status] ?? ''), badge(FEEDBACK_CATEGORY_LABELS[r.category] ?? r.category), h('span', { text: ` ${when(r.lastTime)}` })),
    )
    b.addEventListener('click', () => act(b, () => openFeedback(r.id)))
    return h('li', null, b)
  })
  const shown = feedbackView.report && feedbackView.openId === feedbackView.report.id ? feedbackView.report : null
  put(el, 
    h('p', { class: 'muted', text: _('What it noted down here by itself when something seemed wrong while it worked: no suitable tool, a wrong tool result, a manual that does not match reality, something you asked for that it cannot do. Recording the same problem again within a day only adds to its count. {{total}} in all, {{unread}} not seen yet.', { total: num(data.total), unread: num(data.unread) }) }),
    h('div', { class: 'row filters' }, category, status, h('span', { class: 'spacer' }), list.length > 0 ? exportLink : null),
    h(
      'div',
      { class: 'split' },
      h('div', null, list.length === 0 ? empty(data.total === 0 ? _('Nothing recorded yet') : _('Nothing matches this filter'), data.total === 0 ? _('It records problems by itself when it runs into them.') : _('Try another filter.')) : h('ul', { class: 'picks', 'aria-label': _('Feedback') }, items), data.more > 0 ? h('p', { class: 'hint', text: data.more === 1 ? _('1 older entry is not listed; the export has everything.') : _('{{n}} older entries are not listed; the export has everything.', { n: data.more }) }) : null),
      shown ? feedbackDetail(shown) : h('div', { class: 'card detail' }, empty(list.length > 0 ? _('Click an entry on the left for details') : '', list.length > 0 ? _('Opening one counts as seeing it; the number in the navigation is how many have not been seen yet.') : '')),
    ),
  )
  setCount(data.unread)
}

/** 二级标签“意见簿”旁边的数字：还没看过的条数。 */
function setCount(n) {
  const tab = root?.querySelector('.subtabs button[data-id="feedback"]')
  if (!tab) return
  tab.querySelector('.count')?.remove()
  if (n > 0) tab.append(h('span', { class: 'count', title: _('Entries not seen yet'), text: String(n) }))
}

// ════════ 进出这一页 ════════

function show(tab, arg) {
  current = tab
  // 头一次进这一块：数据到之前先写一句，不留白
  const target = root.querySelector(`[data-tab="${tab}"]`)
  if (target && target.childElementCount === 0) put(target, h('p', { class: 'muted loading', text: _('Loading…') }))
  for (const p of root.querySelectorAll('[data-tab]')) p.hidden = p.dataset.tab !== tab
  for (const b of root.querySelectorAll('.subtabs button')) b.setAttribute('aria-selected', String(b.dataset.id === tab))
  if (tab === 'memory') loadMemory()
  else if (tab === 'methods') showMethods(target)
  else if (tab === 'production') showProduction(target, arg)
  else if (tab === 'manuals') loadManuals()
  else if (tab === 'guide') showGuide(target, arg)
  else loadFeedback()
}

export function enter(el, sub) {
  root = el
  // 同一页里换一块也会再进来一次：先把上一次接的通知退掉
  for (const off of unsubscribe) off()
  unsubscribe = []
  if (el.childElementCount === 0) {
    el.append(h('h1', { class: 'page-title', text: _('Knowledge') }), subTabs(TABS, current, (id) => (location.hash = `#knowledge/${id}`)), ...TABS.map((t) => h('div', { 'data-tab': t.id, hidden: true })))
  }
  setCount(state.overview?.feedback?.unread ?? 0)
  // 地址里可以带一个参数：#knowledge/guide:<指南的一页>
  const colon = sub?.indexOf(':') ?? -1
  const tab = colon >= 0 ? sub.slice(0, colon) : sub
  let arg
  try {
    arg = colon >= 0 ? decodeURIComponent(sub.slice(colon + 1)) : undefined
  } catch {
    arg = undefined
  }
  // 导航上那个数字是意见簿里没看过的条数：有的话，点“知识”先落在意见簿
  show(TABS.some((t) => t.id === tab) ? tab : (state.overview?.feedback?.unread ?? 0) > 0 ? 'feedback' : current, arg)
  unsubscribe = [bus.on('overview', (o) => setCount(o.feedback?.unread ?? 0))]
}

export function leave() {
  for (const off of unsubscribe) off()
  unsubscribe = []
}
