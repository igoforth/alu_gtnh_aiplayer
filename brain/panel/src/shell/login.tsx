'use client'

import { type SubmitEvent, useRef, useState } from 'react'
import { useTranslation } from '@/i18n'
import { api } from '@/lib/api'
import type { EnvTone } from '@/lib/data'

/** The login card. The server's name band is on it too, the same color as the status area's. */
export function Login({ env, onLoggedIn }: { env: { name: string; tone: EnvTone }; onLoggedIn: () => void }) {
  const { _ } = useTranslation()
  const password = useRef<HTMLInputElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async (ev: SubmitEvent<HTMLFormElement>) => {
    ev.preventDefault()
    const input = password.current
    if (!input) return
    setError(null)
    setBusy(true)
    try {
      await api('POST', '/login', { password: input.value })
      input.value = ''
      onLoggedIn()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      input.select()
    } finally {
      setBusy(false)
    }
  }
  return (
    <div id="login" className="login" data-env={env.tone}>
      <form id="login-form" className="login-card" onSubmit={submit}>
        <div id="login-env" className={`env-band ${env.tone}`} role="note" hidden={env.tone === 'none'}>
          {env.name}
        </div>
        <h1>{_('AI player · panel')}</h1>
        <input type="text" name="username" autoComplete="username" defaultValue="owner" hidden />
        <label htmlFor="login-password">{_('Password')}</label>
        <input ref={password} id="login-password" type="password" autoComplete="current-password" required autoFocus />
        <p className="hint">
          {_('The brain printed the password when it first started. It is also saved in config.json in the data directory (panel.password).')}
        </p>
        <p id="login-error" className="error" role="alert" hidden={error === null}>
          {error ?? ''}
        </p>
        <button type="submit" className="primary" disabled={busy}>
          {_('Log in')}
        </button>
      </form>
    </div>
  )
}
