// node:assert/strict for the panel's tests: vitest.config.ts points the module here. It is node:assert/strict with one
// difference. When a compared value is a DOM node, a failure names the node (`<textarea.todo>`) instead of letting
// node:assert print it. node:assert formats a failure with util.inspect to depth 1000, with getters and without custom
// inspectors, and a node React rendered carries React's fiber as an own property: the whole component tree, its hooks'
// state, the stores and i18next with its catalog. A waitFor retrying such a failure every 50 ms grew one test worker
// past 16 GB.

import assert, { AssertionError } from 'node:assert'
import { nodeLabel } from './dom'

const strict = assert.strict
type Compare = (actual: unknown, expected: unknown, message?: string | Error) => void

const isNode = (value: unknown): value is Node => typeof Node !== 'undefined' && value instanceof Node
const label = (value: unknown): string => (isNode(value) ? nodeLabel(value) : typeof value === 'string' ? JSON.stringify(value) : String(value))

function guarded(compare: Compare): Compare {
  return function check(actual, expected, message) {
    if (!isNode(actual) && !isNode(expected)) return compare(actual, expected, message)
    try {
      // With a message of its own, node:assert does not inspect the values
      compare(actual, expected, message ?? 'DOM node comparison')
    } catch (e) {
      if (!(e instanceof AssertionError) || message instanceof Error) throw e
      throw new AssertionError({
        message: message ?? `Expected ${label(expected)}, got ${label(actual)} (${e.operator})`,
        actual: label(actual),
        expected: label(expected),
        operator: e.operator,
        stackStartFn: check,
      })
    }
  }
}

const panelAssert = Object.assign((value: unknown, message?: string | Error) => strict.ok(value, message), strict, {
  equal: guarded(strict.equal),
  strictEqual: guarded(strict.strictEqual),
  notEqual: guarded(strict.notEqual),
  notStrictEqual: guarded(strict.notStrictEqual),
  deepEqual: guarded(strict.deepEqual),
  deepStrictEqual: guarded(strict.deepStrictEqual),
  notDeepEqual: guarded(strict.notDeepEqual),
  notDeepStrictEqual: guarded(strict.notDeepStrictEqual),
}) as typeof strict

export default panelAssert
export const {
  ok,
  equal,
  strictEqual,
  notEqual,
  notStrictEqual,
  deepEqual,
  deepStrictEqual,
  notDeepEqual,
  notDeepStrictEqual,
  match,
  doesNotMatch,
  throws,
  doesNotThrow,
  rejects,
  doesNotReject,
  fail,
} = panelAssert
export { AssertionError }
