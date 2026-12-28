// What the model is shown about small things: an item the pack data has no name for, a cut that would save nothing,
// the done count once the list is full, a turn's start kept whole in the log, and a chat line that starts with the
// speaker's own name.

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'vitest'
import { ItemTable } from '../src/packdata/items.ts'
import { ActivityLog, DETAIL_MAX, TURN_DETAIL_MAX } from '../src/store/activity-log.ts'
import { TODO_DONE_KEPT } from '../src/store/todo.ts'
import type { TodoItem } from '../src/store/todo.ts'
import { withoutOwnName } from '../src/tools/chat.ts'
import { clip, nameOf, useLocalNames } from '../src/tools/format.ts'
import { todoChangesText, todoStateText } from '../src/tools/todo.ts'

describe('what the model is shown', () => {
  afterEach(() => useLocalNames(undefined))

  it('An item the pack data has no name for takes the name the game gave, and none when the game gave none: its id is never passed off as a name', () => {
    const id = 'gregtech:gt.metaitem.01'
    useLocalNames(new ItemTable([{ id, meta: 5535, name: `${id}@5535`, unnamed: true }, { id, meta: 2535, name: 'Coal Dust' }]))
    assert.equal(nameOf({ id, meta: 5535, name: 'Crushed Coal Ore' }), 'Crushed Coal Ore')
    assert.equal(nameOf({ id, meta: 5535, name: 'gt.metaitem.01.5535.name' }), undefined)
    assert.equal(nameOf({ id, meta: 5535 }), undefined)
    assert.equal(nameOf({ id, meta: 2535 }), 'Coal Dust')
  })

  it('A cut is made only when it saves more than its own note takes', () => {
    assert.equal(clip('x'.repeat(274), 200), 'x'.repeat(274))
    assert.equal(clip('x'.repeat(400), 200), `${'x'.repeat(200)}\n…[truncated: 200 more characters]`)
  })

  it('The done count says that it is a limit once the list keeps no more', () => {
    const item = (id: number, state: TodoItem['state']): TodoItem => ({ id, text: `Item ${id}`, state, by: 'talk', at: 0 }) as TodoItem
    const few = [item(1, 'open'), item(2, 'done')]
    const full = [item(1, 'open'), ...Array.from({ length: TODO_DONE_KEPT }, (_, i) => item(i + 2, 'done'))]
    assert.match(todoStateText(few, 0), /^Todo list \(todo\): 1 not done, 0 waiting, 1 done\n/)
    assert.match(todoStateText(full, 0), new RegExp(`^Todo list \\(todo\\): 1 not done, 0 waiting, ${TODO_DONE_KEPT} done \\(only the latest ${TODO_DONE_KEPT} are kept\\)\\n`))
    assert.equal(todoChangesText(few, [], [], 0), '')
    assert.match(todoChangesText(few, [item(1, 'open')], [], 0), /^Todo list \(todo\): not done 1, waiting 0, done 1\n/)
    assert.match(todoChangesText(full, [item(1, 'open')], [], 0), new RegExp(`waiting 0, done ${TODO_DONE_KEPT} \\(only the latest ${TODO_DONE_KEPT} are kept\\)\\n`))
  })

  it("The log keeps a turn's start whole well past where it cuts other details", () => {
    const log = new ActivityLog()
    const text = 'x'.repeat(DETAIL_MAX * 2)
    assert.equal(log.add({ kind: 'turn', turn: 1, text: 'Turn 1 started', detail: text }).detail, text)
    assert.equal(log.add({ kind: 'tool_result', text: 'big', detail: text }).detail!.length < text.length, true)
    assert.equal(log.add({ kind: 'turn', turn: 2, text: 'Turn 2 started', detail: 'x'.repeat(TURN_DETAIL_MAX + 1) }).detail!.startsWith('x'.repeat(TURN_DETAIL_MAX)), true)
  })

  it("A chat line that starts with the speaker's own name goes out without it; other names and a line that is only the name are left alone", () => {
    assert.deepEqual(withoutOwnName('Beta: arc furnace is off', 'Beta'), { text: 'arc furnace is off', dropped: 'Beta:' })
    assert.deepEqual(withoutOwnName('**beta：** 好的', 'Beta'), { text: '好的', dropped: '**beta：**' })
    assert.deepEqual(withoutOwnName('[Beta]: on my way', 'Beta'), { text: 'on my way', dropped: '[Beta]:' })
    assert.deepEqual(withoutOwnName('Alpha: Beta is here', 'Beta'), { text: 'Alpha: Beta is here' })
    assert.deepEqual(withoutOwnName('Betamax: no', 'Beta'), { text: 'Betamax: no' })
    assert.deepEqual(withoutOwnName('Beta:', 'Beta'), { text: 'Beta:' })
  })
})
