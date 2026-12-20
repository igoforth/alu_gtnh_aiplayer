// “清单”页：工作清单（GET/POST/DELETE /api/todo）。交代下来的事还剩哪些——两条线和主人共用这一张：
// 对话线、干活线都会往上写、改、勾掉，主人在这里也能加、改、勾掉、标成在等人、重新打开、删。
// 没做完的（没做、在等人）照编号排在前面；做完的在后面，可以收起来。

import { _ } from './i18n.js'
import { state } from './data.js'
import { addForm, keepFocus, orphanErrors, todoRow, todoUi } from './todo.js'
import { bus, empty, h, put } from './ui.js'

let root = null
let unsubscribe = []
/** 做完的那一块收着没有。 */
let doneOpen = false

function render(force = false) {
  if (!root) return
  // 正在改一条的时候，轮询回来的新清单先不画（填了一半的字会被冲掉）；改完、取消时会再画
  if (!force && todoUi.editing) return
  keepFocus(root, () => paint())
}

function paint() {
  const data = state.todo
  const intro = h('p', { class: 'muted', text: _('What has been handed down and is still left. Both lines share this list with you: the talk line and the work line both add, change and check off items, and so can you. When there are open items and the work line is idle, it is woken up to do them. Changes made here count as yours.') })
  if (!data) return put(root, h('h1', { class: 'page-title', text: _('Todo list') }), intro, h('p', { class: 'muted loading', text: _('Loading…') }))
  if (!data.available) return put(root, h('h1', { class: 'page-title', text: _('Todo list') }), empty(_('This brain has no todo list'), _('The backend does not provide this store.')))
  const items = data.items ?? []
  const pending = items.filter((i) => i.state !== 'done')
  const done = items.filter((i) => i.state === 'done').sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0) || b.id - a.id)
  const c = data.counts ?? {}
  const doneBlock = h(
    'details',
    { class: 'card todo-done', open: doneOpen },
    h('summary', null, h('h2', { text: _('Done ({{n}})', { n: done.length }) }), h('span', { class: 'muted', text: _('(most recent first; only the last 20 are kept)') })),
    done.length === 0 ? h('p', { class: 'muted', text: _('Nothing done yet.') }) : h('ul', { class: 'todo-list' }, done.map((i) => todoRow(i))),
  )
  doneBlock.addEventListener('toggle', () => (doneOpen = doneBlock.open))
  put(
    root,
    h('div', { class: 'row todo-head' }, h('h1', { class: 'page-title fill', text: _('Todo list') }), h('span', { class: 'muted', text: _('{{open}} open · {{waiting}} waiting · {{done}} done', { open: c.open ?? 0, waiting: c.waiting ?? 0, done: c.done ?? 0 }) })),
    intro,
    h(
      'div',
      { class: 'card' },
      h('h2', { text: _('Still to do ({{n}})', { n: pending.length }) }),
      addForm({ full: true }),
      orphanErrors(items),
      pending.length === 0 ? empty(_('Nothing to do on the list'), _('Add one above, or hand it something in chat and it will note it down itself.')) : h('ul', { class: 'todo-list' }, pending.map((i) => todoRow(i))),
    ),
    doneBlock,
  )
}

export function enter(el) {
  root = el
  for (const off of unsubscribe) off()
  todoUi.onChange = () => render(true)
  render(true)
  unsubscribe = [bus.on('todo', () => render())]
}

export function leave() {
  for (const off of unsubscribe) off()
  unsubscribe = []
  todoUi.editing = null
}
