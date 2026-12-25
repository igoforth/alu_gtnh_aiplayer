// The prompt book: every string the model reads goes out to one file and comes back to where it was written.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { readCatalog } from '../src/i18n/index.ts'
import { writeCatalog } from '../scripts/i18n/add.ts'
import { apply, carryTranslations, hashOf, plan, readBook, scan, sourceEntries, writeBook } from '../scripts/prompt-book.ts'
import { tmpDir } from './helpers.ts'

const SOURCE = [
  "import { _ } from '../i18n/agent.ts'",
  "type Way = 'by hand here' | 'in a machine'",
  'export const tool = {',
  "  name: 'dig_box',",
  "  description: 'Dig a box.',",
  "  inputSchema: obj({ id: str('Its id.') }, 'Where to dig'),",
  '  run(n: number, who: string) {',
  "    console.log('this goes to the console')",
  "    if (n === 0) return _(' (turn {{turn}})', { turn: n })",
  "    return `Dug ${n} block(s) for ${who}, ${_('all of them')}.`",
  '  },',
  '}',
  '',
].join('\n')

/** A small tree: one prompt, one manual in both languages, one source file. */
function tree(): string {
  const { dir } = tmpDir()
  const put = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  put('prompts/eng/work.md', 'You are the work line.\n\nDo the job.\n')
  put('manuals/travel.en.md', 'Before a long walk.\n')
  put('manuals/travel.md', '长途之前。\n')
  put('src/tools/dig.ts', SOURCE)
  return dir
}

const edited = (book: string, from: string, to: string): string => {
  assert.equal(book.split(from).length, 2, `${from} once in the book`)
  return book.replace(from, to)
}

describe('prompt book', () => {
  it('takes catalog keys, descriptions and prose from the source, and leaves the rest', () => {
    const found = sourceEntries('src/tools/dig.ts', SOURCE).map((e) => [e.kind, e.line, e.text])
    assert.deepEqual(found, [
      ['spec', 5, 'Dig a box.'],
      ['spec', 6, 'Its id.'],
      ['spec', 6, 'Where to dig'],
      ['key', 9, ' (turn {{turn}})'],
      ['text', 10, "Dug ${n} block(s) for ${who}, ${_('all of them')}."],
    ])
  })

  it('reads back exactly what it wrote, edge spaces and whole files included', () => {
    const entries = scan(tree())
    const book = writeBook(entries)
    assert.ok(book.includes('\n␠(turn {{turn}})\n'), 'a leading space is shown')
    assert.deepEqual(readBook(book).map((e) => [e.kind, e.file, e.text, e.hash]), entries.map((e) => [e.kind, e.file, e.text, hashOf(e.text)]))
    assert.deepEqual(plan(readBook(book), entries), { changes: [], moved: [] })
  })

  it('writes edits back to their file and their place in the source', () => {
    const dir = tree()
    let book = writeBook(scan(dir))
    book = edited(book, 'Do the job.', 'Do the job well.')
    book = edited(book, 'Dig a box.', 'Dig out a box.')
    book = edited(book, 'Dug ${n} block(s)', 'Dug out ${n} block(s)')
    book = edited(book, '␠(turn {{turn}})', '␠(in turn {{turn}})')
    const { changes, moved } = plan(readBook(book), scan(dir))
    assert.deepEqual(moved, [])
    const done = apply(changes, dir)
    assert.deepEqual(done.written, [{ file: 'prompts/eng/work.md', entries: 1 }, { file: 'src/tools/dig.ts', entries: 3 }])
    assert.deepEqual(done.renamed, [{ file: 'src/tools/dig.ts', from: ' (turn {{turn}})', to: ' (in turn {{turn}})' }])
    assert.equal(fs.readFileSync(path.join(dir, 'prompts/eng/work.md'), 'utf8'), 'You are the work line.\n\nDo the job well.\n')
    const source = fs.readFileSync(path.join(dir, 'src/tools/dig.ts'), 'utf8')
    assert.equal(source, SOURCE.replace('Dig a box.', 'Dig out a box.').replace('Dug ${n}', 'Dug out ${n}').replace(' (turn {{turn}})', ' (in turn {{turn}})'))
    // The same book once more: the source already says all of it
    assert.deepEqual(plan(readBook(book), scan(dir)), { changes: [], moved: [] })
  })

  it('leaves a source file alone when the edit would not parse, and a dry run writes nothing', () => {
    const dir = tree()
    const book = edited(writeBook(scan(dir)), 'Dig a box.', "Dig the owner's box.")
    const { changes } = plan(readBook(book), scan(dir))
    const done = apply(changes, dir)
    assert.deepEqual(done.written, [])
    assert.equal(done.broken[0]?.file, 'src/tools/dig.ts')
    assert.equal(fs.readFileSync(path.join(dir, 'src/tools/dig.ts'), 'utf8'), SOURCE)

    const fine = plan(readBook(edited(writeBook(scan(dir)), 'Dig a box.', 'Dig.')), scan(dir))
    assert.equal(apply(fine.changes, dir, true).written.length, 1)
    assert.equal(fs.readFileSync(path.join(dir, 'src/tools/dig.ts'), 'utf8'), SOURCE)
  })

  it('reports an edited entry whose source changed after the export', () => {
    const dir = tree()
    const book = edited(writeBook(scan(dir)), 'Dig a box.', 'Dig out a box.')
    fs.writeFileSync(path.join(dir, 'src/tools/dig.ts'), SOURCE.replace('Dig a box.', 'Dig a hole.'))
    const { changes, moved } = plan(readBook(book), scan(dir))
    assert.deepEqual(changes, [])
    assert.deepEqual(moved.map((m) => m.text), ['Dig out a box.'])
  })

  it('carries a changed key\'s translation, and drops the old key only when nothing uses it', () => {
    const { dir } = tmpDir()
    const file = path.join(dir, 'zho', 'agent', 'agent.po')
    writeCatalog(file, { 'old one': '旧一', 'old two': '旧二', other: '别的' }, 'zho')
    const carried = carryTranslations([{ from: 'old one', to: 'new one' }, { from: 'old two', to: 'new two' }], (key) => key === 'old two', dir)
    assert.deepEqual(carried, ['new one', 'new two'])
    assert.deepEqual(readCatalog(file), { 'new one': '旧一', 'new two': '旧二', 'old two': '旧二', other: '别的' })
  })

  it('exports this tree and finds nothing to write back', () => {
    const entries = scan()
    assert.deepEqual(plan(readBook(writeBook(entries)), entries), { changes: [], moved: [] })
    for (const name of ['prompts/eng/work.md', 'manuals/programs.en.md']) assert.ok(entries.some((e) => e.kind === 'file' && e.file === name), name)
    assert.ok(entries.some((e) => e.kind === 'spec' && e.text.startsWith('Run a JavaScript program you write')), "run_program's description")
    // What only people read is left out unless asked for
    const forPeople = (list: typeof entries): number => list.filter((e) => /^src\/(main\.ts|llm\/chatgpt|bridge\/|vision\/)/.test(e.file)).length
    assert.equal(forPeople(entries), 0)
    assert.ok(forPeople(scan(undefined, true)) > 0)
    assert.ok(entries.some((e) => e.file === 'src/llm/messages.ts'))
  })
})
