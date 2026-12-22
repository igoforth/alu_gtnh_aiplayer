// The page is chosen by the address's hash: #now, #settings/models, #knowledge/guide:<page>. One HTML page holds the
// whole panel, so links inside it (the guide's, the status area's) and old bookmarks keep working.

import { useSyncExternalStore } from 'react'
import { N_ } from '@/i18n'

export const PAGES = {
  now: N_('Now'),
  chat: N_('Chat'),
  todo: N_('Todo'),
  knowledge: N_('Knowledge'),
  build: N_('Build'),
  settings: N_('Settings'),
  squad: N_('Squad'),
} as const
export type PageId = keyof typeof PAGES
/** The pages about the bot shown: what the navigation lists. The squad's page is reached from the roster. */
export const BOT_PAGES = ['now', 'chat', 'todo', 'knowledge', 'build', 'settings'] as const satisfies readonly PageId[]

/** Where the old panel's addresses (#models and the like) land now. */
const OLD_HASHES: Record<string, string> = {
  overview: 'now',
  models: 'settings/models',
  bot: 'settings/player',
  memory: 'knowledge/memory',
  manuals: 'knowledge/manuals',
  feedback: 'knowledge/feedback',
  blueprints: 'build',
}

export interface Route {
  page: PageId
  sub: string | undefined
}

export function parseHash(raw: string): Route {
  let hash = raw.replace(/^#/, '')
  hash = OLD_HASHES[hash] ?? hash
  const [page = '', sub] = hash.split('/')
  return page in PAGES ? { page: page as PageId, sub } : { page: 'now', sub: undefined }
}

function subscribe(listener: () => void): () => void {
  window.addEventListener('hashchange', listener)
  return () => window.removeEventListener('hashchange', listener)
}

/** The hash, as a string so the snapshot compares equal while it does not change. */
const snapshot = (): string => location.hash
const serverSnapshot = (): string => ''

/** The page and sub-page the address asks for; re-renders when it changes. */
export function useRoute(): Route {
  return parseHash(useSyncExternalStore(subscribe, snapshot, serverSnapshot))
}

/** Goes to a page (and sub-page) by changing the hash, as a link would. */
export function go(page: PageId, sub?: string): void {
  location.hash = `#${sub ? `${page}/${sub}` : page}`
}
