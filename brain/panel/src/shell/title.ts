// The browser tab: the server's name first, and the small icon colored by server, so the test and production panels
// open side by side are told apart at a glance.

import { useEffect } from 'react'
import type { EnvTone } from '@/lib/data'

const ENV_COLORS: Record<EnvTone, string> = { prod: '#e5484d', test: '#2fa38a', other: '#6aa5ff', none: '#626b73' }
let iconKey = ''

/** Sets the tab's title and its icon: a colored square with the first letter of the server's name (an SVG, nothing loaded). */
export function useTabTitle(title: string, env: { name: string; tone: EnvTone }): void {
  useEffect(() => {
    document.title = title
  }, [title])
  useEffect(() => {
    const key = `${env.tone}|${env.name}`
    if (key === iconKey) return
    iconKey = key
    const letter = ([...(env.name || '?')][0] ?? '?').replace(/[<>&"']/g, '')
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="${ENV_COLORS[env.tone]}"/><text x="16" y="23" font-size="20" font-family="sans-serif" font-weight="700" text-anchor="middle" fill="#fff">${letter}</text></svg>`
    document.querySelector('link[rel="icon"]')?.setAttribute('href', `data:image/svg+xml,${encodeURIComponent(svg)}`)
  }, [env.tone, env.name])
}
