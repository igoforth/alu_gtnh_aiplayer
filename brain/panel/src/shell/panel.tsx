'use client'

// The panel's root: sets up the language, asks whether this browser is logged in, then shows the login or the panel.
// Nothing renders until the language is known, so the exported HTML is an empty shell and every word on the page
// comes from the catalog.

import { useCallback, useEffect, useState } from 'react'
import { _, initI18n, t } from '@/i18n'
import { api, authLost } from '@/lib/api'
import { dotted } from '@/lib/format'
import { useShownBot } from '@/lib/bot'
import { environmentOf, envTone, startPolling, stopPolling, usePanel } from '@/lib/data'
import { clearLog, startLog } from '@/lib/logstore'
import { startSquad, stopSquad } from '@/lib/squad'
import { hideToast } from '@/lib/toast'
import { App } from './app'
import { Login } from './login'
import { PAGES, useRoute } from './route'
import { useTabTitle } from './title'
import { Toast } from './toast'

type Session = 'asking' | 'login' | 'app'

function Shell() {
  const [session, setSession] = useState<Session>('asking')
  /** The server's name /api/session gives before login (empty when it has none). */
  const [loginServer, setLoginServer] = useState('')
  // Another bot shown: the address changed without a hashchange, so the page is read from it again, and the pages
  // are made anew, with nothing of the bot before in them
  const bot = useShownBot()
  const route = useRoute()
  const s = usePanel()

  const showLogin = useCallback(() => {
    stopPolling()
    stopSquad()
    clearLog()
    hideToast()
    setSession('login')
  }, [])
  const showApp = useCallback(() => {
    setSession('app')
    startPolling()
    startSquad()
    startLog()
  }, [])

  useEffect(() => {
    api<{ authenticated?: boolean; server?: unknown }>('GET', '/session').then(
      (res) => {
        setLoginServer(typeof res.server === 'string' ? res.server.trim() : '')
        if (res.authenticated) showApp()
        else showLogin()
      },
      () => showLogin(),
    )
  }, [showApp, showLogin])

  // A request answered 401: the session is gone
  const lost = authLost.use()
  useEffect(() => {
    if (lost > 0) setSession((was) => (was === 'app' ? (showLogin(), 'login') : was))
  }, [lost, showLogin])

  // Which server: the status's once logged in, /api/session's on the login page
  const env = s.status ? environmentOf(s.status) : { name: loginServer, rules: '', tone: envTone(loginServer) }
  const page = session !== 'app' ? _('Log in') : t(PAGES[route.page])
  useTabTitle(dotted([env.name, page, s.overview?.bot?.name ?? _('AI player')]), env)

  return (
    <>
      {session === 'login' ? <Login env={env} onLoggedIn={showApp} /> : null}
      {session === 'app' ? <App key={bot ?? ''} route={route} tone={env.tone} onLogout={showLogin} /> : null}
      <Toast />
    </>
  )
}

export function Panel() {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    void initI18n().then(() => setReady(true))
  }, [])
  return ready ? <Shell /> : null
}
