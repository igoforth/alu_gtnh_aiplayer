'use client'

// "This server" on the Player tab: what the owner sets once for the whole game server, whichever world it has loaded
// and whichever bot of the squad reads it. For now the time zone of the clock the bots read; empty is the zone of the
// machine the brain runs on.

import type { SubmitEvent } from 'react'
import { Field } from '@/components/ui'
import { useTranslation } from '@/i18n'
import { useClock } from '@/lib/clock'
import { serverNow } from '@/lib/data'
import { botStore, saveBot } from './bot'
import { dropDraft, useBusy, useDraft } from './forms'
import type { ServerSettings } from './types'

const DRAFT = 'bot-server'

let listed: string[] | undefined
/** The zones this browser lists, to choose from under the field. The brain decides what it takes. */
function zoneNames(): string[] {
  if (!listed) {
    try {
      listed = ['UTC', ...Intl.supportedValuesOf('timeZone')]
    } catch {
      listed = ['UTC']
    }
  }
  return listed
}

const pad = (n: number): string => String(n).padStart(2, '0')

/**
 * What a zone's clock shows at a moment, written as the bot is told it: "2026-12-22 23:16 UTC-06:00". undefined for a
 * name this browser does not know as a zone.
 */
export function zoneClock(zone: string, now: number): string | undefined {
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    }).formatToParts(now)
  } catch {
    return undefined
  }
  const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0)
  const [year, month, day, hour, minute] = [part('year'), part('month'), part('day'), part('hour'), part('minute')]
  const east = Math.round((Date.UTC(year, month - 1, day, hour, minute, part('second')) - Math.floor(now / 1000) * 1000) / 60_000)
  const offset = east === 0 ? 'UTC' : `UTC${east > 0 ? '+' : '-'}${pad(Math.floor(Math.abs(east) / 60))}:${pad(Math.abs(east) % 60)}`
  return `${year}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)} ${offset}`
}

export function ServerCard({ name, server }: { name: string; server: ServerSettings }) {
  const { _ } = useTranslation()
  useClock()
  const [v, edit] = useDraft(DRAFT, { timezone: server.timezone })
  const [saving, run] = useBusy()
  const submit = async (ev: SubmitEvent) => {
    ev.preventDefault()
    const saved = await run(() => saveBot({ server: { timezone: v.timezone.trim() } }), _('Saved; it reads the new clock from the next turn'))
    if (saved) {
      botStore.set(saved)
      dropDraft(DRAFT)
    }
  }
  const zone = v.timezone.trim()
  const clock = zoneClock(zone || server.hostTimezone, serverNow())
  return (
    <form className="card" onSubmit={(ev) => void submit(ev)}>
      <h2>{_('This server')}</h2>
      <p className="muted">{_('Kept once for the whole game server: every world it loads has the same, and the bots of a squad all read the same.')}</p>
      <div className="fields">
        <Field
          label={_('Time zone')}
          htmlFor="bf-timezone"
          hint={_(
            'The clock {{name}} reads: the real-world date and time it is told every turn, and the times in what it reads (what was said, the log, the to-do list). An IANA name such as America/Chicago or Asia/Kolkata; leave it empty for the zone of the machine the brain runs on ({{host}}).',
            { name, host: server.hostTimezone },
          )}
        >
          <input
            id="bf-timezone"
            type="text"
            list="bf-timezone-names"
            value={v.timezone}
            onChange={(ev) => edit({ timezone: ev.currentTarget.value })}
            maxLength={64}
            autoComplete="off"
            spellCheck={false}
            placeholder={_("The host's zone ({{host}})", { host: server.hostTimezone })}
          />
          <datalist id="bf-timezone-names">
            {zoneNames().map((zoneName) => (
              <option key={zoneName} value={zoneName} />
            ))}
          </datalist>
        </Field>
      </div>
      <p className="hint" id="bf-timezone-clock">
        {clock !== undefined
          ? zone
            ? _('The clock of {{zone}} shows {{time}} now.', { zone, time: clock })
            : _("The host's clock shows {{time}} now.", { time: clock })
          : _('This browser knows no time zone named {{zone}}.', { zone })}
      </p>
      <div className="row">
        <button type="submit" className="primary" disabled={saving}>
          {_('Save')}
        </button>
      </div>
    </form>
  )
}
