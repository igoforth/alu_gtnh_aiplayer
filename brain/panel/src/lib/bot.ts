// Which bot the panel shows. A squad's leader serves the panel for all of its bots: without `?bot=` in the address it is
// the leader itself, with it the member of that id, whose requests go to /bots/<id>/api/… (docs/SQUAD.md).
// Showing another bot is a link to another address, so the page loads afresh: nothing kept in the browser about one bot,
// and no answer still on its way, can end up under another.

/** The endpoints that are the same whichever bot is shown: the login, and the squad as a whole. */
const SHARED = ['/session', '/login', '/logout', '/settings/password', '/squad']

/** The member shown; null for the bot whose panel this is. */
export function shownBot(): string | null {
  if (typeof location === 'undefined') return null
  return new URLSearchParams(location.search).get('bot') || null
}

/** The address of an endpoint, for the bot shown or for the one named (null: the bot whose panel this is). */
export function apiUrl(path: string, bot: string | null = shownBot()): string {
  const route = path.split('?', 1)[0] ?? path
  return bot === null || SHARED.includes(route) ? `/api${path}` : `/bots/${encodeURIComponent(bot)}/api${path}`
}

/** The address that shows a bot (null: the one whose panel this is), on the page the hash names. */
export function botHref(bot: string | null, hash: string): string {
  return `${bot === null ? '/' : `/?bot=${encodeURIComponent(bot)}`}${hash}`
}
