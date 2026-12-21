// The todo list: one item as it reads in English and in Chinese, and the page's behaviour (only what changed is sent,
// refusals under the item or above the list, the list held while an item is being changed, the add box's text kept,
// the done block folded with the latest first).

import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, it, vi } from 'vitest'
import { setTodo } from '@/lib/data'
import type { TodoItem, TodoList } from '@/lib/types'
import { TodoPage } from '@/views/todo/page'
import { AddForm, TodoRow, todoDraft, todoUi } from '@/views/todo/todo'
import { useLanguage } from './catalog'

const waitingTodo: TodoItem = { id: 3, text: '做 64 块钢板', state: 'waiting', waitingFor: 'Steve', note: '给高炉用', by: 'work', at: Date.now() }

/** The requests the page made (path without /api), and how the brain answers them. */
let requests: { method: string; path: string; body: unknown }[] = []
let answer: (method: string, path: string, body: unknown) => Response = () => Response.json({})

beforeEach(() => {
  requests = []
  answer = () => Response.json({})
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const path = url.replace(/^\/api/, '')
    const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined
    requests.push({ method, path, body })
    return answer(method, path, body)
  })
  todoUi.set({ editing: null, errors: new Map() })
  todoDraft.set({ text: '', note: '' })
})
afterEach(() => vi.unstubAllGlobals())

const row = (item: TodoItem, compact = false): HTMLElement => {
  const { container } = render(
    <ul className="todo-list">
      <TodoRow item={item} compact={compact} />
    </ul>,
  )
  const li = container.querySelector('li')
  assert.ok(li)
  return li
}
const buttons = (el: HTMLElement): string[] => [...el.querySelectorAll('button')].map((b) => b.textContent ?? '')

describe('a todo item in English', () => {
  beforeAll(() => useLanguage('eng'))

  it('a todo item reads in English: its state, what it waits on, who wrote it, and its buttons', () => {
    const li = row(waitingTodo)
    const text = li.textContent ?? ''
    assert.match(text, /#3做 64 块钢板Waiting on someone/)
    assert.match(text, /Waiting on: Steve/)
    assert.match(text, /Note: 给高炉用/)
    assert.match(text, /Work line wrote it today at \d\d:\d\d/)
    assert.deepEqual(buttons(li), ['✓', 'Change', 'Stop waiting', 'Remove…'])
  })

  it('the compact item (the "Now" page) can only be checked off, and does not say who wrote it', () => {
    const li = row(waitingTodo, true)
    assert.equal(li.className, 'todo s-waiting compact')
    assert.deepEqual(buttons(li), ['✓'])
    assert.doesNotMatch(li.textContent ?? '', /wrote it/)
  })

  it('a done item says who checked it off and when, and offers to reopen it', () => {
    const li = row({ id: 5, text: 'Smelt iron', state: 'done', by: 'owner', at: Date.now(), changedBy: 'talk', doneAt: Date.now() })
    assert.match(li.textContent ?? '', /You wrote it today at \d\d:\d\d·Talk line checked it off today at \d\d:\d\d/)
    const check = li.querySelector('.todo-check')
    assert.equal(check?.getAttribute('aria-label'), 'Reopen item 5')
    assert.equal(check?.textContent, '↺')
  })
})

describe('a todo item in Chinese', () => {
  beforeAll(() => useLanguage('zho'))

  it('a todo item', () => {
    const li = row(waitingTodo)
    assert.match(li.textContent ?? '', /#3做 64 块钢板在等人在等：Steve备注：给高炉用干活线 今天 \d\d:\d\d 写的/)
    assert.deepEqual(buttons(li), ['✓', '改', '不等了', '删'])
  })
})

describe('the Todo page', () => {
  beforeAll(() => useLanguage('eng'))

  let version = 0
  /** A todo list the brain would send (each one different, so the panel takes it). */
  const list = (items: TodoItem[]): TodoList => {
    version++
    const count = (state: string) => items.filter((i) => i.state === state).length
    return { available: true, counts: { open: count('open'), waiting: count('waiting'), done: count('done') }, items: items.map((i) => ({ ...i, v: version })) }
  }
  const item = (id: number, text: string, extra: Partial<TodoItem> = {}): TodoItem => ({ id, text, state: 'open', by: 'owner', at: Date.now(), ...extra })
  const show = (items: TodoItem[]) => act(() => setTodo(list(items)))
  const liOf = (id: number): HTMLElement => {
    const li = screen.getByText(`#${id}`).closest('li')
    assert.ok(li)
    return li
  }
  const click = (el: Element | null) => {
    assert.ok(el)
    fireEvent.click(el)
  }
  const buttonIn = (el: HTMLElement, text: string): HTMLElement => {
    const button = [...el.querySelectorAll('button')].find((b) => b.textContent === text)
    assert.ok(button, `no button ${text}`)
    return button
  }
  /** The edit form's fields (the add box above the list has the same labels). */
  const editText = (): HTMLTextAreaElement | null => document.querySelector('.todo-form textarea')
  const editNote = (): HTMLInputElement | null => document.querySelector('.todo-form input[aria-label="Notes"]')
  /** The brain accepts a change and answers with this list. */
  const accepts = (items: TodoItem[]) => {
    answer = (method) => (method === 'POST' ? Response.json(list(items)) : Response.json({ removed: true }))
  }

  it('changing an item sends only the fields that changed', async () => {
    await show([item(3, 'Make 64 steel plates', { state: 'waiting', waitingFor: 'Steve', note: 'for the furnace' })])
    render(<TodoPage sub={undefined} />)
    click(buttonIn(liOf(3), 'Change'))
    const li = editText()?.closest('li')
    assert.ok(li)
    assert.equal(editText()?.value, 'Make 64 steel plates')
    assert.equal(document.activeElement, editText())
    fireEvent.change(editNote() as HTMLInputElement, { target: { value: 'for blast furnace no. 2 ' } })
    accepts([item(3, 'Make 64 steel plates', { state: 'waiting', waitingFor: 'Steve', note: 'for blast furnace no. 2' })])
    fireEvent.submit(li.querySelector('form') as HTMLFormElement)
    await waitFor(() => assert.equal(editText(), null))
    assert.deepEqual(requests, [{ method: 'POST', path: '/todo', body: { change: [{ id: 3, note: 'for blast furnace no. 2' }] } }])
    assert.match(liOf(3).textContent ?? '', /Note: for blast furnace no\. 2/)
  })

  it('saving with nothing changed sends nothing and closes the form', async () => {
    await show([item(4, 'Dig the cellar')])
    render(<TodoPage sub={undefined} />)
    click(buttonIn(liOf(4), 'Change'))
    fireEvent.submit(editText()?.closest('form') as HTMLFormElement)
    await waitFor(() => assert.equal(editText(), null))
    assert.deepEqual(requests, [])
  })

  it("a refusal is shown under the item in the backend's words", async () => {
    await show([item(6, 'Build a hut')])
    render(<TodoPage sub={undefined} />)
    answer = () => Response.json({ error: { code: 'bad_request', message: '#6 is already done.' } }, { status: 400 })
    click(liOf(6).querySelector('.todo-check'))
    await waitFor(() => assert.equal(liOf(6).querySelector('.error')?.textContent, 'Could not change it: #6 is already done.'))
    assert.deepEqual(requests[0], { method: 'POST', path: '/todo', body: { change: [{ id: 6, state: 'done' }] } })
  })

  it('a refusal for an item no longer on the list goes above the list until "Got it"', async () => {
    await show([item(7, 'Fetch sand'), item(8, 'Fetch clay')])
    render(<TodoPage sub={undefined} />)
    answer = () => Response.json({ error: { code: 'bad_request', message: '#7 is not on the list.' } }, { status: 400 })
    click(liOf(7).querySelector('.todo-check'))
    await waitFor(() => assert.ok(liOf(7).querySelector('.error')))
    await show([item(8, 'Fetch clay')])
    const orphans = document.querySelector('.todo-orphans')
    assert.equal(orphans?.textContent, 'Could not change item 7 (it is no longer on the list; it may have just been removed): #7 is not on the list. Got it')
    click(screen.getByRole('button', { name: 'Got it' }))
    assert.equal(document.querySelector('.todo-orphans'), null)
  })

  it('while an item is being changed a polled list is not drawn; it is once the change is cancelled, and what was typed survives the poll', async () => {
    await show([item(9, 'Plant wheat')])
    render(<TodoPage sub={undefined} />)
    click(buttonIn(liOf(9), 'Change'))
    fireEvent.change(editText() as HTMLTextAreaElement, { target: { value: 'Plant wheat and carrots' } })
    await show([item(9, 'Plant wheat'), item(10, 'Feed the cows')])
    assert.equal(screen.queryByText('#10'), null)
    assert.equal(editText()?.value, 'Plant wheat and carrots')
    click(screen.getByRole('button', { name: 'Cancel' }))
    assert.ok(screen.getByText('#10'))
  })

  it('check off, reopen, mark as waiting on someone, stop waiting, remove: each sends what it should', async () => {
    await show([
      item(11, 'Mine coal'),
      item(12, 'Smelt ore', { state: 'waiting', waitingFor: 'coal' }),
      item(13, 'Old thing', { state: 'done', doneAt: Date.now() }),
    ])
    render(<TodoPage sub={undefined} />)
    const sent = () => requests.map((r) => [r.method, JSON.stringify(r.body)])

    accepts([
      item(11, 'Mine coal', { state: 'done', doneAt: Date.now() }),
      item(12, 'Smelt ore', { state: 'waiting', waitingFor: 'coal' }),
      item(13, 'Old thing', { state: 'done' }),
    ])
    click(liOf(11).querySelector('.todo-check'))
    await waitFor(() => assert.equal(liOf(11).className, 'todo s-done'))

    accepts([item(11, 'Mine coal'), item(12, 'Smelt ore', { state: 'waiting', waitingFor: 'coal' }), item(13, 'Old thing', { state: 'done' })])
    click(liOf(11).querySelector('.todo-check'))
    await waitFor(() => assert.equal(liOf(11).className, 'todo s-open'))

    click(buttonIn(liOf(11), 'Waiting on…'))
    fireEvent.change(screen.getByRole('textbox', { name: 'What it is waiting on' }), { target: { value: ' Steve bringing a pickaxe ' } })
    accepts([
      item(11, 'Mine coal', { state: 'waiting', waitingFor: 'Steve bringing a pickaxe' }),
      item(12, 'Smelt ore', { state: 'waiting', waitingFor: 'coal' }),
    ])
    fireEvent.submit(screen.getByRole('textbox', { name: 'What it is waiting on' }).closest('form') as HTMLFormElement)
    await waitFor(() => assert.match(liOf(11).textContent ?? '', /Waiting on: Steve bringing a pickaxe/))

    accepts([item(11, 'Mine coal', { state: 'waiting', waitingFor: 'Steve bringing a pickaxe' }), item(12, 'Smelt ore')])
    click(buttonIn(liOf(12), 'Stop waiting'))
    await waitFor(() => assert.equal(liOf(12).className, 'todo s-open'))

    vi.stubGlobal('confirm', () => true)
    click(buttonIn(liOf(12), 'Remove…'))
    await waitFor(() => assert.equal(requests.length, 5))

    assert.deepEqual(sent(), [
      ['POST', '{"change":[{"id":11,"state":"done"}]}'],
      ['POST', '{"change":[{"id":11,"state":"open"}]}'],
      ['POST', '{"change":[{"id":11,"waitingFor":"Steve bringing a pickaxe"}]}'],
      ['POST', '{"change":[{"id":12,"state":"open"}]}'],
      ['DELETE', '{"id":12}'],
    ])
  })

  it('removing asks first, and sends nothing when the viewer says no', async () => {
    await show([item(14, 'Keep this')])
    render(<TodoPage sub={undefined} />)
    vi.stubGlobal('confirm', () => false)
    click(buttonIn(liOf(14), 'Remove…'))
    assert.deepEqual(requests, [])
  })

  it('text typed in the add box survives polls, and moving to the "Now" page\'s box; adding sends text and note and clears them', async () => {
    await show([item(15, 'One')])
    render(<TodoPage sub={undefined} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'What to do' }), { target: { value: 'Two ' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: 'soon' } })
    await show([item(15, 'One'), item(16, 'Three')])
    assert.equal((screen.getByRole('textbox', { name: 'What to do' }) as HTMLInputElement).value, 'Two ')
    cleanup()
    render(<AddForm />)
    assert.equal((screen.getByRole('textbox', { name: 'What to do' }) as HTMLInputElement).value, 'Two ')
    assert.equal(screen.queryByRole('textbox', { name: 'Notes' }), null)
    cleanup()
    render(<TodoPage sub={undefined} />)
    accepts([item(15, 'One'), item(16, 'Three'), item(17, 'Two', { note: 'soon' })])
    fireEvent.submit(screen.getByRole('textbox', { name: 'What to do' }).closest('form') as HTMLFormElement)
    await waitFor(() => assert.ok(screen.getByText('#17')))
    assert.deepEqual(requests[0]?.body, { add: [{ text: 'Two', note: 'soon' }] })
    assert.equal((screen.getByRole('textbox', { name: 'What to do' }) as HTMLInputElement).value, '')
    assert.equal((screen.getByRole('textbox', { name: 'Notes' }) as HTMLInputElement).value, '')
  })

  it('a refused add says why under the box', async () => {
    await show([item(18, 'One more')])
    render(<TodoPage sub={undefined} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'What to do' }), { target: { value: 'x' } })
    answer = () => Response.json({ error: { code: 'bad_request', message: 'The list already has 100 unfinished items.' } }, { status: 400 })
    fireEvent.submit(screen.getByRole('textbox', { name: 'What to do' }).closest('form') as HTMLFormElement)
    await waitFor(() => assert.equal(document.querySelector('.todo-add .error')?.textContent, 'Could not add it: The list already has 100 unfinished items.'))
    assert.equal((screen.getByRole('textbox', { name: 'What to do' }) as HTMLInputElement).value, 'x')
  })

  it('the done block is folded by default, the latest finished first; the counts are in the head', async () => {
    const now = Date.now()
    await show([
      item(19, 'Open one'),
      item(20, 'Finished first', { state: 'done', doneAt: now - 60_000 }),
      item(21, 'Finished last', { state: 'done', doneAt: now }),
      item(22, 'Waiting one', { state: 'waiting', waitingFor: 'Alex' }),
    ])
    render(<TodoPage sub={undefined} />)
    const done = document.querySelector('details.todo-done') as HTMLDetailsElement
    assert.equal(done.open, false)
    assert.equal(done.querySelector('summary h2')?.textContent, 'Done (2)')
    assert.deepEqual(
      [...done.querySelectorAll('.todo-id')].map((e) => e.textContent),
      ['#21', '#20'],
    )
    assert.deepEqual(
      [...document.querySelectorAll('.card:not(.todo-done) .todo-id')].map((e) => e.textContent),
      ['#19', '#22'],
    )
    assert.equal(document.querySelector('.todo-head .muted')?.textContent, '1 open · 1 waiting · 2 done')
  })

  it('a brain without a todo list says so', async () => {
    await act(() => setTodo({ available: false, counts: { open: 0, waiting: 0, done: 0 }, items: [] }))
    render(<TodoPage sub={undefined} />)
    assert.ok(screen.getByText('This brain has no todo list'))
  })
})
