import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { compact, duration, num } from '@/lib/format'
import { bearing, dimName, facing, gameClock, taskName, taskState } from '@/lib/game'
import { useLanguage } from './catalog'

await useLanguage('eng')

describe('the panel in English', () => {
  it('formats durations and game words in English', () => {
    assert.deepEqual([duration(400), duration(11_800), duration(125_000), duration(4_320_000)], ['400 ms', '12 s', '2 min 05 s', '1 h 12 min'])
    assert.deepEqual([taskName('haul'), taskName('mystery'), dimName(-1), dimName(7), facing(90)], ['Haul items', 'mystery', 'Nether', 'Dimension 7', 'West'])
    assert.deepEqual([taskName(undefined), taskState('done'), taskState('odd'), dimName(null)], ['Task', 'Done', 'odd', 'Unknown dimension'])
  })

  it('reads directions, the time of day and numbers', () => {
    assert.deepEqual([bearing(0, -5), bearing(5, 0), bearing(-3, 3), bearing(0, 0)], ['North', 'East', 'Southwest', ''])
    assert.deepEqual([facing(0), facing(-90), facing(180), facing('x')], ['South', 'East', 'North', ''])
    assert.deepEqual([gameClock(0), gameClock(18000), gameClock(undefined)], ['06:00', '00:00', ''])
    assert.deepEqual([num(181204), num(undefined), compact(181204), compact(1234567), compact(9999)], ['181,204', '–', '181k', '1.23M', '9999'])
  })
})
