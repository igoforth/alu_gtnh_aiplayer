// The clock the model reads: the server's time zone (set once, shared by the squad's brains) and what is written and
// read on it.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, it } from 'vitest'
import { realTime } from '../src/agent/context.ts'
import { clockTime, eventLine } from '../src/agent/events.ts'
import { ServerSettingsStore, UnknownTimeZone } from '../src/store/server-settings.ts'
import { clockText, dateText, hostTimeZone, momentOf, offsetLabel, sameDate, timeZoneNamed, useTimeZone, wallTime } from '../src/time-zone.ts'
import { logStamp, parseLogTime } from '../src/tools/log.ts'
import { todoLine } from '../src/tools/todo.ts'
import { tmpDir } from './helpers.ts'

const hostZone = process.env.TZ
afterEach(() => {
  useTimeZone(() => '')
  if (hostZone === undefined) delete process.env.TZ
  else process.env.TZ = hostZone
})

describe('time zone names', () => {
  it('takes the IANA zones this runtime knows, written in any case, and UTC', () => {
    assert.equal(timeZoneNamed('America/Chicago'), 'America/Chicago')
    assert.equal(timeZoneNamed(' america/chicago '), 'America/Chicago')
    assert.equal(timeZoneNamed('UTC'), 'UTC')
    assert.equal(timeZoneNamed('utc'), 'UTC')
    assert.equal(timeZoneNamed('America/Argentina/Buenos_Aires'), 'America/Argentina/Buenos_Aires')
    // A name the runtime lists under another ("Asia/Calcutta") is a zone all the same, kept as written
    assert.equal(timeZoneNamed('Asia/Kolkata'), 'Asia/Kolkata')
    assert.equal(timeZoneNamed('Etc/GMT+5'), 'Etc/GMT+5')
  })

  it('takes nothing else', () => {
    for (const name of ['', 'Mars/Olympus', 'Chicago', 'central time', '+05:30', '-06:00', 'UTC+8', 'America/Chicago; rm', '../etc/passwd', '2026']) {
      assert.equal(timeZoneNamed(name), undefined, name)
    }
  })

  it('names the host zone', () => {
    process.env.TZ = 'Asia/Tokyo'
    assert.equal(hostTimeZone(), 'Asia/Tokyo')
  })
})

describe('the clock of a zone', () => {
  it('follows daylight saving time: Chicago is six hours behind UTC in winter and five in summer', () => {
    const winter = Date.UTC(2026, 0, 15, 18, 5, 9)
    assert.deepEqual(wallTime(winter, 'America/Chicago'), { year: 2026, month: 1, day: 15, hour: 12, minute: 5, second: 9, weekday: 4, offsetMinutes: -360 })
    const summer = Date.UTC(2026, 6, 15, 18, 5, 9)
    assert.deepEqual(wallTime(summer, 'America/Chicago'), { year: 2026, month: 7, day: 15, hour: 13, minute: 5, second: 9, weekday: 3, offsetMinutes: -300 })
    // The second before the clocks go forward on 8 March 2026, and the second they do
    const change = Date.UTC(2026, 2, 8, 8, 0, 0)
    assert.equal(clockText(change - 1000, true, 'America/Chicago'), '01:59:59')
    assert.equal(clockText(change, true, 'America/Chicago'), '03:00:00')
    assert.deepEqual([offsetLabel(wallTime(change - 1000, 'America/Chicago').offsetMinutes), offsetLabel(wallTime(change, 'America/Chicago').offsetMinutes)], ['UTC-06:00', 'UTC-05:00'])
  })

  it('handles an offset that is not whole hours, and a date that differs from the UTC date', () => {
    const t = Date.UTC(2026, 11, 23, 19, 16, 30)
    assert.deepEqual(wallTime(t, 'Asia/Kolkata'), { year: 2026, month: 12, day: 24, hour: 0, minute: 46, second: 30, weekday: 4, offsetMinutes: 330 })
    assert.equal(dateText(t, 'Asia/Kolkata'), '2026-12-24')
    assert.equal(clockText(t, false, 'Asia/Kolkata'), '00:46')
    assert.equal(offsetLabel(330), 'UTC+05:30')
    assert.equal(offsetLabel(wallTime(t, 'America/St_Johns').offsetMinutes), 'UTC-03:30')
    assert.equal(offsetLabel(0), 'UTC')
    assert.equal(sameDate(t, t - 60 * 60_000, 'Asia/Kolkata'), false)
    assert.equal(sameDate(t, t - 60 * 60_000, 'UTC'), true)
  })

  it('is the host clock while no zone is set, and for a name the runtime does not know', () => {
    process.env.TZ = 'Asia/Tokyo'
    const t = Date.UTC(2026, 11, 23, 19, 16, 30)
    assert.deepEqual(wallTime(t, ''), { year: 2026, month: 12, day: 24, hour: 4, minute: 16, second: 30, weekday: 4, offsetMinutes: 540 })
    assert.deepEqual(wallTime(t), wallTime(t, ''))
    assert.deepEqual(wallTime(t, 'Mars/Olympus'), wallTime(t, ''))
  })

  it('finds the moment a clock shows a time, across the changes of the clock', () => {
    const zone = 'America/Chicago'
    assert.equal(momentOf({ year: 2026, month: 1, day: 15, hour: 12, minute: 5, second: 9, ms: 7 }, zone), Date.UTC(2026, 0, 15, 18, 5, 9, 7))
    assert.equal(momentOf({ year: 2026, month: 7, day: 15, hour: 13 }, zone), Date.UTC(2026, 6, 15, 18))
    // The day the clocks go forward: before, the skipped half past two (read as half past three), after
    assert.equal(momentOf({ year: 2026, month: 3, day: 8, hour: 1, minute: 30 }, zone), Date.UTC(2026, 2, 8, 7, 30))
    assert.equal(momentOf({ year: 2026, month: 3, day: 8, hour: 2, minute: 30 }, zone), Date.UTC(2026, 2, 8, 8, 30))
    assert.equal(momentOf({ year: 2026, month: 3, day: 8, hour: 12 }, zone), Date.UTC(2026, 2, 8, 17))
    assert.equal(momentOf({ year: 2026, month: 3, day: 9, hour: 1 }, zone), Date.UTC(2026, 2, 9, 6))
    // The day they go back: half past one comes twice, and the first is meant
    assert.equal(momentOf({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, zone), Date.UTC(2026, 10, 1, 6, 30))
    assert.equal(momentOf({ year: 2026, month: 11, day: 1, hour: 3 }, zone), Date.UTC(2026, 10, 1, 9))
    assert.equal(momentOf({ year: 2026, month: 10, day: 31, hour: 23 }, zone), Date.UTC(2026, 10, 1, 4))
    assert.equal(momentOf({ year: 2026, month: 12, day: 24, hour: 0, minute: 46 }, 'Asia/Kolkata'), Date.UTC(2026, 11, 23, 19, 16))
    // Every hour of a year comes back as the hour it was
    for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2027, 0, 1); t += 3_600_000) {
      const w = wallTime(t, zone)
      const back = momentOf(w, zone)
      // The second of two equal hours comes back as the first
      assert.ok(back === t || back === t - 3_600_000, new Date(t).toISOString())
    }
    process.env.TZ = 'Asia/Tokyo'
    assert.equal(momentOf({ year: 2026, month: 12, day: 24, hour: 4, minute: 16 }, ''), Date.UTC(2026, 11, 23, 19, 16))
  })
})

describe('the server settings', () => {
  it('start with the host zone, keep a zone in the shared folder, and refuse a name that is no zone', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const store = new ServerSettingsStore(tmp.dir)
    assert.deepEqual(store.get(), { timezone: '' })
    assert.equal(fs.existsSync(path.join(tmp.dir, 'server-settings.json')), false)
    assert.deepEqual(store.set({ timezone: ' america/chicago ' }), { timezone: 'America/Chicago' })
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp.dir, 'server-settings.json'), 'utf8')), { timezone: 'America/Chicago' })
    assert.throws(() => store.set({ timezone: 'Mars/Olympus' }), (e) => e instanceof UnknownTimeZone && e.timezone === 'Mars/Olympus')
    assert.deepEqual(store.get(), { timezone: 'America/Chicago' })
    // Nothing given: nothing changes
    assert.deepEqual(store.set({}), { timezone: 'America/Chicago' })
    // Empty is the host zone again
    assert.deepEqual(store.set({ timezone: '' }), { timezone: '' })
    assert.deepEqual(new ServerSettingsStore(tmp.dir).get(), { timezone: '' })
  })

  it("another brain of the squad reads what one wrote, without restarting; a file that holds no zone is the host's", (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const leader = new ServerSettingsStore(tmp.dir)
    const member = new ServerSettingsStore(tmp.dir)
    assert.equal(member.get().timezone, '')
    leader.set({ timezone: 'Asia/Kolkata' })
    assert.equal(member.get().timezone, 'Asia/Kolkata')
    member.set({ timezone: 'UTC' })
    assert.equal(leader.get().timezone, 'UTC')
    fs.writeFileSync(path.join(tmp.dir, 'server-settings.json'), JSON.stringify({ timezone: 'Mars/Olympus' }))
    assert.equal(leader.get().timezone, '')
    fs.writeFileSync(path.join(tmp.dir, 'server-settings.json'), JSON.stringify(['America/Chicago']))
    assert.equal(member.get().timezone, '')
  })
})

describe('what the model reads follows the server zone', () => {
  const NOW = Date.UTC(2026, 11, 23, 5, 16, 40)

  it('the real time line, whatever the host zone is', () => {
    process.env.TZ = 'UTC'
    assert.equal(realTime(NOW), '2026-12-23 05:16 UTC (Wednesday)')
    useTimeZone(() => 'America/Chicago')
    assert.equal(realTime(NOW), '2026-12-22 23:16 UTC-06:00 (Tuesday)')
    assert.equal(realTime(Date.UTC(2026, 6, 4, 0, 30)), '2026-07-03 19:30 UTC-05:00 (Friday)')
    useTimeZone(() => 'Asia/Kolkata')
    assert.equal(realTime(NOW), '2026-12-23 10:46 UTC+05:30 (Wednesday)')
    useTimeZone(() => 'UTC')
    process.env.TZ = 'Asia/Tokyo'
    assert.equal(realTime(NOW), '2026-12-23 05:16 UTC (Wednesday)')
  })

  it('a change of the setting shows at once', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    process.env.TZ = 'UTC'
    const store = new ServerSettingsStore(tmp.dir)
    useTimeZone(() => store.get().timezone)
    assert.equal(clockTime(NOW), '05:16:40')
    new ServerSettingsStore(tmp.dir).set({ timezone: 'Asia/Kolkata' })
    assert.equal(clockTime(NOW), '10:46:40')
  })

  it('the times of events, of the log and of the to-do list', () => {
    process.env.TZ = 'UTC'
    useTimeZone(() => 'America/Chicago')
    const said = { type: 'chat', time: NOW, sender: 'Steve', text: 'hello' } as const
    // 05:16 UTC on the 23rd is 23:16 on the 22nd in Chicago; fifty minutes later it is the 23rd there
    assert.match(eventLine(said as never, NOW + 60_000), /^\[23:16:40\] /)
    assert.match(eventLine(said as never, NOW + 50 * 60_000), /^\[12\/22 23:16:40\] /)
    assert.equal(logStamp(NOW), '12-22 23:16:40')
    const item = { id: 1, text: 'smelt the iron', state: 'done', by: 'talk', at: NOW, doneAt: NOW } as const
    assert.equal(todoLine(item as never, NOW + 60_000), '- #1 done 23:16: smelt the iron')
    assert.equal(todoLine(item as never, NOW + 50 * 60_000), '- #1 done 12-22 23:16: smelt the iron')
  })

  it('a time the model writes is read on the same clock', () => {
    process.env.TZ = 'UTC'
    useTimeZone(() => 'America/Chicago')
    // "Today" is the 22nd in Chicago
    assert.equal(parseLogTime('23:16', NOW, false), Date.UTC(2026, 11, 23, 5, 16, 0))
    assert.equal(parseLogTime('23:16', NOW, true), Date.UTC(2026, 11, 23, 5, 16, 59, 999))
    assert.equal(parseLogTime('12-22', NOW, false), Date.UTC(2026, 11, 22, 6))
    assert.equal(parseLogTime('2026-07-04', NOW, true), Date.UTC(2026, 6, 5, 4, 59, 59, 999))
    assert.equal(parseLogTime('2026-07-04 14:30:05', NOW, false), Date.UTC(2026, 6, 4, 19, 30, 5))
    // What it reads in the log comes back as the same moment
    assert.equal(parseLogTime(logStamp(NOW), NOW, false), NOW - (NOW % 1000))
    useTimeZone(() => 'Asia/Kolkata')
    assert.equal(parseLogTime('10:46', NOW, false), Date.UTC(2026, 11, 23, 5, 16))
  })
})
