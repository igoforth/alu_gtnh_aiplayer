import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { realTime } from '../src/agent/context.ts'

const zone = process.env.TZ
afterEach(() => {
  if (zone === undefined) delete process.env.TZ
  else process.env.TZ = zone
})

const NOW = Date.UTC(2026, 11, 23, 5, 16)

test('the real time line names the zone of the host clock it reads', () => {
  process.env.TZ = 'UTC'
  assert.equal(realTime(NOW), '2026-12-23 05:16 UTC (Wednesday)')
  process.env.TZ = 'America/Chicago'
  assert.equal(realTime(NOW), '2026-12-22 23:16 UTC-06:00 (Tuesday)')
  process.env.TZ = 'Asia/Kolkata'
  assert.equal(realTime(NOW), '2026-12-23 10:46 UTC+05:30 (Wednesday)')
})
