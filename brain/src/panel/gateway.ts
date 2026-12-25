// One panel for a whole squad (docs/SQUAD.md): the leader's panel shows every bot. What the browser asks about a member
// goes to the leader's panel as /bots/<id>/api/…, and is passed on to that member's own panel on this machine.
//
// The leader checks the login and the Origin, then vouches for the request with the member's key: made anew each time the
// member's panel starts, and kept only in the squad's shared file, which only the squad's brains can read. The browser
// never sees a member's address, key or session.

import http from 'node:http'
import type { SquadIdentity, SquadListResult } from '../bridge/protocol.ts'
import type { SquadMember, SquadStore } from '../store/squad.ts'
import { SQUAD_GONE_MS } from '../store/squad.ts'

export const SQUAD_KEY_HEADER = 'x-aiplayer-squad-key'

/** What of a browser's request reaches the member. Cookies, the Origin and the client's address stay behind. */
const PASSED_ON = ['accept', 'accept-language', 'content-type', 'content-length', 'last-event-id', 'x-panel-lang', 'if-none-match'] as const
/** What of the member's answer does not reach the browser: its cookies, and what belongs to the one connection. */
const KEPT_BACK = new Set(['set-cookie', 'connection', 'keep-alive', 'transfer-encoding'])

/** Where a member's panel is, and what opens it. */
export interface PanelDoor {
  url: string
  key: string
}

/** The address this machine reaches a panel at: one that listens on every interface is asked over the loopback. */
export function doorUrl(host: string, port: number): string {
  const at = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host
  return `http://${at.includes(':') ? `[${at}]` : at}:${port}`
}

/** The member's panel did not answer, or did not take the key. */
export class DoorClosed extends Error {}

/**
 * Passes a request on and streams the answer back (the live log is one that never ends). Rejects with DoorClosed while
 * nothing has been answered yet; an answer that breaks off later breaks off for the browser too.
 */
export function passOn(req: http.IncomingMessage, res: http.ServerResponse, door: PanelDoor, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const headers: http.OutgoingHttpHeaders = { [SQUAD_KEY_HEADER]: door.key }
    for (const name of PASSED_ON) {
      const value = req.headers[name]
      if (value !== undefined) headers[name] = String(value)
    }
    const out = http.request(`${door.url}${path}`, { method: req.method ?? 'GET', headers })
    out.on('response', (answer) => {
      // The key is a new one since the member's panel restarted a moment ago. Not a 401: that would log the browser out
      if (answer.statusCode === 401) {
        answer.resume()
        reject(new DoorClosed('the key was refused'))
        return
      }
      for (const [name, value] of Object.entries(answer.headers)) if (value !== undefined && !KEPT_BACK.has(name)) res.setHeader(name, value)
      res.writeHead(answer.statusCode ?? 502)
      res.flushHeaders()
      answer.on('error', () => res.destroy())
      answer.on('aborted', () => res.destroy())
      answer.pipe(res)
      res.on('close', resolve)
    })
    out.on('error', (e) => {
      if (res.headersSent) res.destroy()
      reject(new DoorClosed(e.message))
    })
    // The browser went away: the member need not go on answering
    res.on('close', () => out.destroy())
    req.pipe(out)
  })
}

/** A stored identity of a managed squad as the panel shows it: without its speaking style, which is long and not shown. */
export type BoardIdentity = Omit<SquadIdentity, 'style'>

/**
 * GET /api/squad: everyone in the squad and what each is doing, for the leader's panel. managed: what the game server
 * keeps and runs (squad.list), when it does; a member's `identity` is the id of its entry there.
 */
export interface SquadBoard {
  members: (Pick<SquadMember, 'id' | 'name' | 'role' | 'doing' | 'seenAt' | 'identity'> & { running: boolean })[]
  managed?: { max: number; running: number; identities: BoardIdentity[] }
}

export function squadBoard(store: SquadStore, now: number, list?: SquadListResult): SquadBoard {
  return {
    members: store.members().map((m) => ({ ...m, running: now - m.seenAt < SQUAD_GONE_MS })),
    ...(list ? { managed: { max: list.max, running: list.running, identities: list.identities.map(({ style: _style, ...shown }) => shown) } } : {}),
  }
}
