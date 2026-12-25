// Which bot the panel shows. A squad's leader serves the panel for all of its bots: without `?bot=` in the address it is
// the leader itself, with it the member of that id, whose requests go to /bots/<id>/api/… (docs/SQUAD.md).
// Showing another bot changes the address without loading the page again. Nothing of one bot may end up under
// another, so at that moment everything held about the bot is forgotten (lib/store.ts), the pages are made anew
// (the shell keys them by the bot), and an answer still on its way for the bot shown before never arrives (lib/api.ts).

import { createStore, forgetBot } from './store'

/** The endpoints that are the same whichever bot is shown: the login, and the squad as a whole. */
const SHARED = ['/session', '/login', '/logout', '/settings/password', '/squad']

const routeOf = (path: string): string => path.split('?', 1)[0] ?? path

/** Whether an endpoint is about the bot shown, and not the same for the whole squad (/squad and what is under it). */
export const isAboutBot = (path: string): boolean => !SHARED.includes(routeOf(path)) && !routeOf(path).startsWith('/squad/')

/** The member shown; null for the bot whose panel this is. */
export function shownBot(): string | null {
  if (typeof location === 'undefined') return null
  return new URLSearchParams(location.search).get('bot') || null
}

/** The address of an endpoint, for the bot shown or for the one named (null: the bot whose panel this is). */
export function apiUrl(path: string, bot: string | null = shownBot()): string {
  return bot === null || !isAboutBot(path) ? `/api${path}` : `/bots/${encodeURIComponent(bot)}/api${path}`
}

/** The address that shows a bot (null: the one whose panel this is), on the page the hash names. */
export function botHref(bot: string | null, hash: string): string {
  return `${bot === null ? '/' : `/?bot=${encodeURIComponent(bot)}`}${hash}`
}

/** How many times the bot shown has changed; a request compares it before and after (lib/api.ts). */
let count = 0
const shows = createStore(0, 'shared')
let shown: string | null = null

export const botShows = (): number => count

/** The bot shown, in a component: it draws again when another is shown. */
export function useShownBot(): string | null {
  shows.use()
  return shownBot()
}

/** The address now names another bot than the one held: forget that one. */
function addressChanged(): void {
  const bot = shownBot()
  if (bot === shown) return
  shown = bot
  // Counted first: what is asked while forgetting is already about the new bot
  count += 1
  forgetBot()
  shows.set(count)
}

if (typeof window !== 'undefined') {
  shown = shownBot()
  // Back and forward between bots
  window.addEventListener('popstate', addressChanged)
}

/** Shows a bot on the page the hash names; `replace` when the address before must not be gone back to. */
export function showBot(bot: string | null, hash: string, how: 'push' | 'replace' = 'push'): void {
  shown = shownBot()
  if (bot === shown) {
    if (location.hash !== hash) location.hash = hash
    return
  }
  if (how === 'replace') history.replaceState(null, '', botHref(bot, hash))
  else history.pushState(null, '', botHref(bot, hash))
  addressChanged()
}

/** For a link to a bot (its href is botHref's): a plain click shows the bot in this page; any other opens the link as usual. */
export function botLink(
  bot: string | null,
  hash: string,
): (event: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; preventDefault(): void }) => void {
  return (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    showBot(bot, hash)
  }
}
