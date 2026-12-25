// One short handshake with the body, before the brain opens its stores, to learn which world the server has loaded
// (hello.worldId). A brain the mod starts is told in its environment and does not need this; one started by hand is
// not, and what it opens depends on the world. It sends no resume position, so the body replays nothing to it.

import net from 'node:net'
import { isRecord } from '../util.ts'

export interface ProbedWorld {
  worldId?: string
  worldName?: string
}

/**
 * The world fields of the body's hello result: an empty object from a body that reports none, undefined when the body
 * could not be reached or refused within the time given.
 */
export function probeWorld(opts: { host: string; port: number; token: string; clientName: string; timeoutMs: number }): Promise<ProbedWorld | undefined> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: opts.host, port: opts.port })
    let buffer = ''
    const finish = (result: ProbedWorld | undefined): void => {
      clearTimeout(timer)
      socket.destroy()
      resolve(result)
    }
    const timer = setTimeout(() => finish(undefined), opts.timeoutMs)
    socket.setEncoding('utf8')
    socket.once('connect', () => socket.write(`${JSON.stringify({ id: 1, method: 'hello', params: { token: opts.token, client: opts.clientName } })}\n`))
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const end = buffer.indexOf('\n')
      if (end < 0) return
      try {
        const message: unknown = JSON.parse(buffer.slice(0, end))
        const result = isRecord(message) && message.ok === true && isRecord(message.result) ? message.result : undefined
        if (!result) return finish(undefined)
        finish({ ...(typeof result.worldId === 'string' ? { worldId: result.worldId } : {}), ...(typeof result.worldName === 'string' ? { worldName: result.worldName } : {}) })
      } catch {
        finish(undefined)
      }
    })
    socket.on('error', () => finish(undefined))
    socket.on('close', () => finish(undefined))
  })
}
