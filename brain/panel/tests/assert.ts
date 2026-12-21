// node:assert/strict for the panel's tests: vitest.config.ts points the module here. It is node:assert/strict except
// for comparisons involving DOM nodes: those it makes itself (a node equals only itself) and, when they fail, names the
// nodes (`<textarea.todo>`). node:assert must never see a node: it builds every failure's diff with util.inspect to
// depth 1000, with getters and without custom inspectors (even when a message is given), and a node React rendered
// carries React's fiber as an own property: the whole component tree, its hooks' state, the stores and i18next with
// its catalog. A waitFor retrying such a failure grew one test worker past 16 GB and the OOM killer took the session.

import assert, { AssertionError } from 'node:assert'
import { isDeepStrictEqual } from 'node:util'
import { nodeLabel } from './dom'

const strict = assert.strict

const isNode = (value: unknown): value is Node => typeof Node !== 'undefined' && value instanceof Node
/** A node, or an array holding one: compared here, never by node:assert. */
const holdsNode = (value: unknown): boolean => isNode(value) || (Array.isArray(value) && value.some(isNode))
const label = (value: unknown): string => {
  if (isNode(value)) return nodeLabel(value)
  if (Array.isArray(value)) return `[${value.map(label).join(', ')}]`
  return typeof value === 'string' ? JSON.stringify(value) : String(value)
}
/** Equality with nodes in it: a node is equal only to itself; other values as node:assert/strict compares them. */
const same = (a: unknown, b: unknown, deep: boolean): boolean => {
  if (isNode(a) || isNode(b)) return a === b
  if (Array.isArray(a) && Array.isArray(b) && (a.some(isNode) || b.some(isNode))) return a.length === b.length && a.every((x, n) => same(x, b[n], deep))
  return deep ? isDeepStrictEqual(a, b) : Object.is(a, b)
}

type Compare = (actual: unknown, expected: unknown, message?: string | Error) => void

function guarded(compare: Compare, operator: string, deep: boolean, negate: boolean): Compare {
  return function check(actual, expected, message) {
    if (!holdsNode(actual) && !holdsNode(expected)) return compare(actual, expected, message)
    if (same(actual, expected, deep) !== negate) return
    if (message instanceof Error) throw message
    throw new AssertionError({
      message: message ?? `Expected ${negate ? 'anything but ' : ''}${label(expected)}, got ${label(actual)} (${operator})`,
      actual: label(actual),
      expected: label(expected),
      operator,
      stackStartFn: check,
    })
  }
}

const panelAssert = Object.assign((value: unknown, message?: string | Error) => strict.ok(value, message), strict, {
  equal: guarded(strict.equal, 'strictEqual', false, false),
  strictEqual: guarded(strict.strictEqual, 'strictEqual', false, false),
  notEqual: guarded(strict.notEqual, 'notStrictEqual', false, true),
  notStrictEqual: guarded(strict.notStrictEqual, 'notStrictEqual', false, true),
  deepEqual: guarded(strict.deepEqual, 'deepStrictEqual', true, false),
  deepStrictEqual: guarded(strict.deepStrictEqual, 'deepStrictEqual', true, false),
  notDeepEqual: guarded(strict.notDeepEqual, 'notDeepStrictEqual', true, true),
  notDeepStrictEqual: guarded(strict.notDeepStrictEqual, 'notDeepStrictEqual', true, true),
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
