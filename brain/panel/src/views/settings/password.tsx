'use client'

// Settings → Panel password. The brain answers a change with a new session cookie for this browser; every other
// sign-in stops working. What is typed here stays in this form only (it is not kept as a draft).

import { type SubmitEvent, useState } from 'react'
import { Field } from '@/components/ui'
import { useTranslation } from '@/i18n'
import { api } from '@/lib/api'
import { toast } from '@/lib/toast'
import { useBusy } from './forms'

const EMPTY = { current: '', next: '', repeat: '' }

export function PasswordTab() {
  const { _ } = useTranslation()
  const [v, setV] = useState(EMPTY)
  const [saving, run] = useBusy()
  const submit = async (ev: SubmitEvent) => {
    ev.preventDefault()
    if (v.next !== v.repeat) {
      toast(_('The two new passwords do not match'), true)
      return
    }
    const ok = await run(
      () => api('PUT', '/settings/password', { current: v.current, next: v.next }),
      _('Password changed; sign-ins elsewhere are no longer valid'),
    )
    if (ok) setV(EMPTY)
  }
  return (
    <form className="card" onSubmit={(ev) => void submit(ev)}>
      <h2>{_('Panel password')}</h2>
      {/* For password managers: which account these passwords belong to */}
      <input type="text" name="username" autoComplete="username" defaultValue="owner" hidden />
      <div className="fields">
        <Field label={_('Current password')} htmlFor="sf-pw-current">
          <input
            id="sf-pw-current"
            type="password"
            autoComplete="current-password"
            required
            value={v.current}
            onChange={(ev) => setV({ ...v, current: ev.currentTarget.value })}
          />
        </Field>
        <Field label={_('New password (at least 8 characters)')} htmlFor="sf-pw-next">
          <input
            id="sf-pw-next"
            type="password"
            autoComplete="new-password"
            required
            minLength={8}
            value={v.next}
            onChange={(ev) => setV({ ...v, next: ev.currentTarget.value })}
          />
        </Field>
        <Field label={_('New password again')} htmlFor="sf-pw-repeat">
          <input
            id="sf-pw-repeat"
            type="password"
            autoComplete="new-password"
            required
            minLength={8}
            value={v.repeat}
            onChange={(ev) => setV({ ...v, repeat: ev.currentTarget.value })}
          />
        </Field>
      </div>
      <p className="hint">
        {_(
          'The password is kept in config.json in the data directory. If you forget it, edit panel.password in that file and restart the brain. After a change, sign-ins in all other browsers stop working; this browser stays signed in.',
        )}
      </p>
      <p className="hint">
        {_(
          'The panel is plain HTTP: fine on a home LAN. To reach it over a network you do not trust, use an SSH tunnel or a reverse proxy with HTTPS; do not expose this port to the internet.',
        )}
      </p>
      <div className="row">
        <button type="submit" className="primary" disabled={saving}>
          {_('Change password')}
        </button>
      </div>
    </form>
  )
}
