// Client for the bridge protocol: connecting, hello, reconnecting with backoff, resuming with serverEpoch + lastSeq,
// request timeouts, event dispatch.

import net from 'node:net'
import { BridgeError, MAX_LINE_BYTES, PROTOCOL_VERSION } from './protocol.ts'
import type { BridgeEvent, HelloResult } from './protocol.ts'
import { errorText } from '../util.ts'
import { _ } from '../i18n/agent.ts'

/**
 * unconfigured: no token is configured, so it neither connects nor retries; the layer above calls restart() after the
 * config changes.
 */
export type BridgeConnState = 'stopped' | 'unconfigured' | 'connecting' | 'connected' | 'waiting'

export interface ResumeState {
  serverEpoch: string
  lastSeq: number
}

export interface BridgeStatus {
  state: BridgeConnState
  address: string
  hello?: HelloResult
  connectedAt?: number
  /** Why the most recent connection failed or dropped (for the panel). */
  lastError?: string
}

export interface ReadyInfo {
  hello: HelloResult
  /**
   * The server has restarted (or this is the first connection): earlier seq values are void, and the layer above
   * should fetch the state again.
   */
  epochChanged: boolean
  /** This client's first handshake with the server ever (there was no saved resume position). */
  firstContact: boolean
}

export interface BridgeClientOptions {
  /** Called before every connection, so a config change doesn't require rebuilding the client. */
  address: () => { host: string; port: number }
  /**
   * Called before every connection. undefined means no token is configured yet: don't connect, don't retry.
   * Throws an Error (with a message for people to read) when one is configured but can't be read (missing file and so
   * on); it is then retried with backoff.
   */
  token: () => string | undefined
  clientName: string
  requestTimeoutMs?: number
  connectTimeoutMs?: number
  reconnectMinMs?: number
  reconnectMaxMs?: number
  /** Saves the resume position to disk. Without it the position is only kept in memory. */
  resume?: { load(): ResumeState | undefined; save(state: ResumeState): void }
  log?: (message: string) => void
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
  method: string
}

export class BridgeClient {
  private readonly opts: BridgeClientOptions
  private readonly requestTimeoutMs: number
  private readonly connectTimeoutMs: number
  private readonly reconnectMinMs: number
  private readonly reconnectMaxMs: number

  private state: BridgeConnState = 'stopped'
  /**
   * True after start() and before stop(). This decides whether to reconnect, not state (which is also stopped before
   * the first connection).
   */
  private started = false
  private socket: net.Socket | undefined
  private ready = false
  private nextId = 1
  private pending = new Map<number, Pending>()
  private chunks: Buffer[] = []
  private chunkBytes = 0
  private attempt = 0
  private reconnectTimer: NodeJS.Timeout | undefined
  private resumeState: ResumeState | undefined
  private hello: HelloResult | undefined
  private connectedAt: number | undefined
  private lastError: string | undefined
  private addressText = ''

  private readonly eventListeners = new Set<(event: BridgeEvent) => void>()
  private readonly statusListeners = new Set<(status: BridgeStatus) => void>()
  private readonly readyListeners = new Set<(info: ReadyInfo) => void>()

  constructor(opts: BridgeClientOptions) {
    this.opts = opts
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 10_000
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 5000
    this.reconnectMinMs = opts.reconnectMinMs ?? 500
    this.reconnectMaxMs = opts.reconnectMaxMs ?? 15_000
    this.resumeState = opts.resume?.load()
  }

  // ── Public interface ──

  start(): void {
    if (this.started) return
    this.started = true
    this.attempt = 0
    this.connect()
  }

  stop(): void {
    this.started = false
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
    const socket = this.socket
    this.socket = undefined
    this.ready = false
    this.setState('stopped')
    if (socket) {
      socket.removeAllListeners()
      socket.on('error', () => {})
      socket.destroy()
    }
    this.failPending(new BridgeError('disconnected', 'bridge client stopped'))
  }

  /**
   * Call after the connection parameters (address, token) have changed: drops the current connection and starts over
   * with the new ones.
   */
  restart(): void {
    this.stop()
    this.lastError = undefined
    this.start()
  }

  status(): BridgeStatus {
    const s: BridgeStatus = { state: this.state, address: this.addressText }
    if (this.state === 'connected' && this.hello) s.hello = this.hello
    if (this.state === 'connected' && this.connectedAt !== undefined) s.connectedAt = this.connectedAt
    if (this.lastError !== undefined && this.state !== 'connected') s.lastError = this.lastError
    return s
  }

  isConnected(): boolean {
    return this.state === 'connected' && this.ready
  }

  /**
   * Sends a request. Rejects with a BridgeError when not connected, on timeout, and when the other side returns an
   * error.
   */
  request(method: string, params: Record<string, unknown> = {}, opts: { timeoutMs?: number } = {}): Promise<unknown> {
    if (!this.isConnected()) {
      return Promise.reject(new BridgeError('disconnected', 'bridge is not connected to the game server'))
    }
    return this.send(method, params, opts.timeoutMs ?? this.requestTimeoutMs)
  }

  onEvent(fn: (event: BridgeEvent) => void): () => void {
    this.eventListeners.add(fn)
    return () => this.eventListeners.delete(fn)
  }

  onStatus(fn: (status: BridgeStatus) => void): () => void {
    this.statusListeners.add(fn)
    return () => this.statusListeners.delete(fn)
  }

  /** Called after every successful handshake (reconnects included). */
  onReady(fn: (info: ReadyInfo) => void): () => void {
    this.readyListeners.add(fn)
    return () => this.readyListeners.delete(fn)
  }

  // ── Connection ──

  private log(message: string): void {
    this.opts.log?.(message)
  }

  private setState(state: BridgeConnState): void {
    if (this.state === state) return
    this.state = state
    const status = this.status()
    for (const fn of this.statusListeners) {
      try {
        fn(status)
      } catch (e) {
        this.log(`status listener failed: ${errorText(e)}`)
      }
    }
  }

  private connect(): void {
    this.reconnectTimer = undefined
    let token: string | undefined
    let address: { host: string; port: number }
    try {
      address = this.opts.address()
      this.addressText = `${address.host}:${address.port}`
      token = this.opts.token()
    } catch (e) {
      this.lastError = errorText(e)
      this.scheduleReconnect(false)
      return
    }
    if (token === undefined) {
      this.lastError = undefined
      this.setState('unconfigured')
      return
    }

    this.setState('connecting')
    this.chunks = []
    this.chunkBytes = 0
    this.ready = false
    const socket = net.connect({ host: address.host, port: address.port })
    this.socket = socket
    socket.setNoDelay(true)
    socket.setKeepAlive(true, 30_000)

    const connectTimer = setTimeout(() => {
      socket.destroy(new Error(`connect timed out after ${this.connectTimeoutMs} ms`))
    }, this.connectTimeoutMs)

    socket.once('connect', () => {
      clearTimeout(connectTimer)
      this.handshake(socket, token)
    })
    socket.on('data', (chunk: Buffer) => {
      if (this.socket === socket) this.onData(socket, chunk)
    })
    socket.on('error', (e: Error) => {
      if (this.socket === socket) this.lastError = e.message
    })
    socket.on('close', () => {
      clearTimeout(connectTimer)
      if (this.socket !== socket) return
      this.socket = undefined
      const wasReady = this.ready
      this.ready = false
      this.failPending(new BridgeError('disconnected', 'connection to the game server was lost'))
      if (wasReady) {
        this.lastError = this.lastError ?? 'connection closed'
        this.log(`disconnected from ${this.addressText}`)
      }
      if (this.started) this.scheduleReconnect(wasReady)
    })
  }

  private handshake(socket: net.Socket, token: string): void {
    const params: Record<string, unknown> = { token, client: this.opts.clientName }
    const resume = this.resumeState
    if (resume) {
      params.serverEpoch = resume.serverEpoch
      params.lastSeq = resume.lastSeq
    }
    // Replayed events may arrive in the same TCP packet as the hello response. A synchronous callback is used here
    // instead of await, so that the handshake result (epoch, resume position, ready notification) is fully processed
    // before the event lines that follow.
    this.sendRaw(
      'hello',
      params,
      this.requestTimeoutMs,
      (result) => this.onHello(socket, resume, result),
      (error) => this.onHelloFailed(socket, error),
    )
  }

  private onHello(socket: net.Socket, resume: ResumeState | undefined, raw: unknown): void {
    if (this.socket !== socket) return
    try {
      const result = raw as Partial<HelloResult> | null
      if (!result || typeof result.serverEpoch !== 'string') {
        throw new BridgeError('internal', 'hello response has no serverEpoch')
      }
      const hello: HelloResult = {
        protocol: typeof result.protocol === 'number' ? result.protocol : 0,
        serverEpoch: result.serverEpoch,
        seq: typeof result.seq === 'number' ? result.seq : 0,
      }
      if (typeof result.modVersion === 'string') hello.modVersion = result.modVersion
      if (typeof result.mcVersion === 'string') hello.mcVersion = result.mcVersion
      if (result.role === 'leader' || result.role === 'member' || result.role === 'tool') hello.role = result.role
      if (result.managed === true) hello.managed = true
      if (typeof result.identity === 'string') hello.identity = result.identity
      if (typeof result.worldId === 'string') {
        hello.worldId = result.worldId
        if (typeof result.worldName === 'string') hello.worldName = result.worldName
      }

      // The body starts replaying right after this response (see the "Handshake" section of the protocol):
      // - same epoch: replays events with seq > lastSeq, and the position stays put;
      // - different epoch (the server restarted): replays every event since this start, so lastSeq is reset to zero;
      // - no epoch sent (a brand-new client): nothing is replayed; listen from after hello.seq (the last event
      //   already sent).
      const epochChanged = !resume || resume.serverEpoch !== hello.serverEpoch
      if (epochChanged) this.saveResume({ serverEpoch: hello.serverEpoch, lastSeq: resume ? 0 : hello.seq })
      if (hello.protocol !== PROTOCOL_VERSION) {
        this.log(`warning: mod speaks protocol ${hello.protocol}, this client was written for ${PROTOCOL_VERSION}`)
      }

      this.hello = hello
      this.connectedAt = Date.now()
      this.lastError = undefined
      this.attempt = 0
      this.ready = true
      this.setState('connected')
      this.log(
        `connected to ${this.addressText} (mod ${hello.modVersion ?? '?'}, epoch ${hello.serverEpoch}` +
          `${!resume ? `, first contact, listening after seq ${hello.seq}` : epochChanged ? ', server restarted, replaying its events' : `, resuming after seq ${resume.lastSeq}`})`,
      )
      for (const fn of this.readyListeners) {
        try {
          fn({ hello, epochChanged, firstContact: !resume })
        } catch (e) {
          this.log(`ready listener failed: ${errorText(e)}`)
        }
      }
    } catch (e) {
      this.onHelloFailed(socket, e instanceof Error ? e : new Error(String(e)))
    }
  }

  private onHelloFailed(socket: net.Socket, e: Error): void {
    if (this.socket !== socket) return
    const code = e instanceof BridgeError ? e.code : 'internal'
    // Failures caused by a dropped connection are handled by close; don't overwrite the reason it recorded
    if (code === 'disconnected') return
    // lastError is kept as the status the panel shows, in the bot's language; the log line is plain English
    this.lastError = code === 'unauthorized' ? _('The token was refused (unauthorized): {{error}}', { error: e.message }) : _('The handshake failed: {{error}}', { error: e.message })
    this.log(code === 'unauthorized' ? `token refused (unauthorized): ${e.message}` : `handshake failed: ${e.message}`)
    // Retrying quickly makes no sense with a wrong token, so go straight to the longest interval
    if (code === 'unauthorized') this.attempt = 30
    socket.destroy()
  }

  private scheduleReconnect(wasConnected: boolean): void {
    if (!this.started) return
    this.setState('waiting')
    if (wasConnected) this.attempt = 0
    const backoff = Math.min(this.reconnectMaxMs, this.reconnectMinMs * 2 ** Math.min(this.attempt, 20))
    const delay = Math.round(backoff * (0.8 + Math.random() * 0.4))
    this.attempt++
    this.reconnectTimer = setTimeout(() => this.connect(), delay)
  }

  // ── Sending and receiving ──

  private send(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => this.sendRaw(method, params, timeoutMs, resolve, reject))
  }

  /** resolve / reject are called synchronously when the response line arrives. */
  private sendRaw(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    resolve: (value: unknown) => void,
    reject: (error: Error) => void,
  ): void {
    const socket = this.socket
    if (!socket || socket.destroyed) {
      reject(new BridgeError('disconnected', 'bridge is not connected to the game server'))
      return
    }
    const id = this.nextId++
    const line = `${JSON.stringify({ id, method, params })}\n`
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
      reject(new BridgeError('too_large', `request ${method} exceeds the 4 MiB line limit`))
      return
    }
    const timer = setTimeout(() => {
      this.pending.delete(id)
      reject(new BridgeError('timeout', `no response to ${method} within ${timeoutMs} ms`))
    }, timeoutMs)
    this.pending.set(id, { resolve, reject, timer, method })
    socket.write(line)
  }

  private failPending(error: BridgeError): void {
    const pending = [...this.pending.values()]
    this.pending.clear()
    for (const p of pending) {
      clearTimeout(p.timer)
      p.reject(error)
    }
  }

  private onData(socket: net.Socket, chunk: Buffer): void {
    let rest = chunk
    for (;;) {
      const nl = rest.indexOf(0x0a)
      if (nl === -1) break
      const head = rest.subarray(0, nl)
      const line = this.chunks.length > 0 ? Buffer.concat([...this.chunks, head]) : head
      this.chunks = []
      this.chunkBytes = 0
      rest = rest.subarray(nl + 1)
      if (line.length > 0) this.onLine(line.toString('utf8'))
      if (this.socket !== socket) return
    }
    if (rest.length > 0) {
      this.chunks.push(rest)
      this.chunkBytes += rest.length
      if (this.chunkBytes > MAX_LINE_BYTES) {
        this.lastError = 'received a line longer than 4 MiB'
        socket.destroy(new Error(this.lastError))
      }
    }
  }

  private onLine(line: string): void {
    let msg: unknown
    try {
      msg = JSON.parse(line)
    } catch {
      this.log(`ignored a line that is not JSON: ${line.slice(0, 120)}`)
      return
    }
    if (msg === null || typeof msg !== 'object') return
    const m = msg as Record<string, unknown>

    if (typeof m.id === 'number') {
      const p = this.pending.get(m.id)
      if (!p) return // a response that arrived after the timeout
      this.pending.delete(m.id)
      clearTimeout(p.timer)
      if (m.ok === true) {
        p.resolve(m.result ?? {})
      } else {
        const err = (m.error ?? {}) as Record<string, unknown>
        const code = typeof err.code === 'string' ? err.code : 'internal'
        const message = typeof err.message === 'string' ? err.message : `${p.method} failed`
        p.reject(new BridgeError(code, message))
      }
      return
    }

    if (typeof m.event === 'string') {
      const event: BridgeEvent = {
        event: m.event,
        data: m.data !== null && typeof m.data === 'object' ? (m.data as Record<string, unknown>) : {},
      }
      if (typeof m.time === 'number') event.time = m.time
      if (typeof m.seq === 'number') {
        event.seq = m.seq
        const resume = this.resumeState
        // The resumed stream and the live stream may overlap, so deduplicate by seq
        if (resume && m.seq <= resume.lastSeq) return
        if (resume) this.saveResume({ serverEpoch: resume.serverEpoch, lastSeq: m.seq })
      }
      for (const fn of this.eventListeners) {
        try {
          fn(event)
        } catch (e) {
          this.log(`event listener failed on ${event.event}: ${errorText(e)}`)
        }
      }
    }
  }

  private saveResume(state: ResumeState): void {
    this.resumeState = state
    try {
      this.opts.resume?.save(state)
    } catch (e) {
      this.log(`failed to save resume state: ${errorText(e)}`)
    }
  }
}
