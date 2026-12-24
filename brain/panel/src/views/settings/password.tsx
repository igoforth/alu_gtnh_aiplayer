'use client'

// Settings → Panel password. The brain answers a change with a new session cookie for this browser; every other
// sign-in stops working. What is typed here stays in this form only (it is not kept as a draft).

import type { SubmitEvent } from 'react'
import { FormCard, InputField, useBusy, useFields } from '@/components/form'
import { useTranslation } from '@/i18n'
import { api } from '@/lib/api'
import { toast } from '@/lib/toast'

const EMPTY = { current: '', next: '', repeat: '' }
const fresh = { type: 'password', autoComplete: 'new-password', required: true, minLength: 8 } as const

export function PasswordTab() {
  const { _ } = useTranslation()
  const form = useFields(EMPTY)
  const [v, , clear] = form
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
    if (ok) clear()
  }
  return (
    <FormCard title={_('Panel password')} busy={saving} submitLabel={_('Change password')} onSubmit={submit}>
      {/* For password managers: which account these passwords belong to */}
      <input type="text" name="username" autoComplete="username" defaultValue="owner" hidden />
      <div className="fields">
        <InputField form={form} name="current" id="sf-pw-current" label={_('Current password')} type="password" autoComplete="current-password" required />
        <InputField form={form} name="next" id="sf-pw-next" label={_('New password (at least 8 characters)')} {...fresh} />
        <InputField form={form} name="repeat" id="sf-pw-repeat" label={_('New password again')} {...fresh} />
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
    </FormCard>
  )
}
