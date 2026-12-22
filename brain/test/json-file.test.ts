import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { JsonFile } from '../src/store/json-file.ts'
import { tmpDir, waitFor } from './helpers.ts'

const parse = (raw: unknown) => (raw as { n: number } | undefined) ?? { n: 0 }

describe('JsonFile saving at intervals', () => {
  it("A failed timed save doesn't throw out of the timer; the change is kept and a later retry writes it", async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const file = path.join(tmp.dir, 'state.json')
    const errors: unknown[][] = []
    const original = console.error
    console.error = (...args: unknown[]) => errors.push(args)
    t.onTestFinished(() => {
      console.error = original
    })
    const store = new JsonFile(file, parse, { throttleMs: 10, retryMs: 30 })
    // The target is taken by a directory that isn't empty, so the rename is bound to fail
    fs.mkdirSync(path.join(file, 'x'), { recursive: true })
    store.set({ n: 1 })
    await waitFor('the first write failed', () => errors.length > 0)
    fs.rmSync(file, { recursive: true })
    await waitFor('written after the retry', () => fs.existsSync(file) && fs.statSync(file).isFile())
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { n: 1 })
    assert.deepEqual(fs.readdirSync(tmp.dir), ['state.json'], 'no temporary file is left')
  })

  it('When the write in flush fails it throws, the change still counts as unwritten, and the next flush writes it', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const file = path.join(tmp.dir, 'state.json')
    const store = new JsonFile(file, parse, { throttleMs: 60_000 })
    fs.mkdirSync(path.join(file, 'x'), { recursive: true })
    store.set({ n: 2 })
    assert.throws(() => store.flush())
    fs.rmSync(file, { recursive: true })
    store.flush()
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { n: 2 })
  })
})
