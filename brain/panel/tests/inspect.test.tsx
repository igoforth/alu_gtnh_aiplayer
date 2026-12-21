// Failed assertions about DOM nodes stay small (tests/assert.ts, aliased as node:assert/strict). Without that, a node
// React rendered was printed with its fiber, through the whole app: one failing waitFor in a page test ran a worker
// out of memory and took the machine's down with it.

import assert, { AssertionError } from 'node:assert/strict'
import { render } from '@testing-library/react'
import { describe, it } from 'vitest'

const failureOf = (fn: () => void): AssertionError => {
  try {
    fn()
  } catch (e) {
    if (e instanceof AssertionError) return e
    throw e
  }
  throw new Error('it did not fail')
}

describe('assertions about DOM nodes', () => {
  it('a failed comparison with a node React rendered names the node, in a short message', () => {
    const { container } = render(
      <form id="edit" className="todo-form row">
        <textarea defaultValue="Make 64 steel plates" />
      </form>,
    )
    const textarea = container.querySelector('textarea')
    assert.ok(textarea)
    assert.ok(
      Object.keys(textarea).some((k) => k.startsWith('__reactFiber')),
      'React keeps its fiber on the node',
    )
    const e = failureOf(() => assert.equal(textarea, null))
    assert.ok(e.message.startsWith('Expected null, got <textarea> (strictEqual)'), e.message)
    assert.ok(e.message.length < 200, `${e.message.length} characters`)
    assert.equal(e.actual, '<textarea>')
    const form = failureOf(() => assert.deepEqual(container.firstChild, document.body))
    assert.ok(form.message.startsWith('Expected <body>, got <form#edit.todo-form.row> (deepStrictEqual)'), form.message)
    const list = failureOf(() => assert.deepEqual([textarea, null], [textarea, container.firstChild]))
    assert.ok(list.message.startsWith('Expected [<textarea>, <form#edit.todo-form.row>], got [<textarea>, null]'), list.message)
    assert.ok(failureOf(() => assert.notEqual(textarea, textarea)).message.startsWith('Expected anything but <textarea>'))
    assert.ok(failureOf(() => assert.equal(textarea, null, 'the form closes')).message.startsWith('the form closes'))
  })

  it('comparisons that hold, and comparisons of other values, behave as node:assert/strict', () => {
    const { container } = render(<p className="todo-note">Note</p>)
    const note = container.querySelector('p')
    assert.equal(note, container.firstChild)
    assert.notEqual(note, null)
    assert.deepEqual([note, 1], [container.firstChild, 1])
    assert.deepEqual({ a: [1] }, { a: [1] })
    assert.match(failureOf(() => assert.equal(1, 2)).message, /Expected values to be strictly equal/)
    assert.throws(() => assert.deepEqual({ a: 1 }, { a: 2 }))
  })
})
