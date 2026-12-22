// Managed mode: the game server's mod starts this brain as its child process (AIPLAYER_MANAGED=1).
//   - The mod writes one line to the brain's standard input, {"token":"…"}: the bridge token. It comes this way and
//     not in the arguments or the environment, which other processes can read and which the Claude Code provider
//     copies to its own child.
//   - The mod then keeps that pipe open and never writes to it again. When it ends, the parent is gone (stopped,
//     crashed or killed) and the brain shuts down; this is also how the mod asks for an orderly stop.
//   - Once connected, the brain tells the mod where its panel listens (brain.ready).
// Without AIPLAYER_MANAGED=1 none of this runs and standard input is never touched.

import type { Readable } from 'node:stream'
import type { BridgeApi } from './bridge/api.ts'
import { BridgeError } from './bridge/protocol.ts'
import { errorText, isRecord } from './util.ts'

/**
 * Exit code for "this start can't work as it was set up": whoever supervises the brain doesn't start it again
 * (EX_CONFIG of sysexits.h).
 */
export const EXIT_CONFIG = 78

/** The token line is short; a parent that sends more than this is not speaking this protocol. */
const TOKEN_LINE_MAX_BYTES = 4096
/** The parent writes the line right after starting the process. */
const TOKEN_LINE_TIMEOUT_MS = 10_000

/** The start was set up wrongly by the parent; the process ends with EXIT_CONFIG. */
export class ManagedStartError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ManagedStartError'
  }
}

export function isManaged(env: NodeJS.ProcessEnv): boolean {
  return env.AIPLAYER_MANAGED === '1'
}

function parseTokenLine(line: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    throw new ManagedStartError('the first line on standard input is not JSON; expected {"token":"…"}')
  }
  if (!isRecord(parsed) || typeof parsed.token !== 'string') {
    throw new ManagedStartError('the first line on standard input has no "token" string; expected {"token":"…"}')
  }
  // The same shape the token file must have: one run of printable characters
  if (parsed.token.length === 0 || parsed.token.length > 256 || !/^[\x21-\x7e]+$/.test(parsed.token)) {
    throw new ManagedStartError('the "token" on standard input does not look like a bridge token (1 to 256 printable characters with no spaces)')
  }
  return parsed.token
}

export interface ManagedOptions {
  /** Standard input of the process. */
  input: Readable
  /** How long to wait for the token line. */
  timeoutMs?: number
  /** Called when the parent is gone and nothing was set with onParentGone yet. */
  parentGoneEarly: () => void
  log: (message: string) => void
}

export class Managed {
  /** The bridge token the parent gave this process. */
  readonly token: string
  private readonly log: (message: string) => void
  private parentGone: () => void
  private gone = false
  private unknownMethodLogged = false

  private constructor(token: string, opts: ManagedOptions) {
    this.token = token
    this.log = opts.log
    this.parentGone = opts.parentGoneEarly
  }

  /**
   * Reads the token line and from then on watches the input for its end. Rejects with ManagedStartError when the
   * line doesn't come, or is not what the parent should send.
   */
  static start(opts: ManagedOptions): Promise<Managed> {
    const { input } = opts
    return new Promise<Managed>((resolve, reject) => {
      let managed: Managed | undefined
      let failed = false
      let chunks: Buffer[] = []
      let size = 0
      const fail = (message: string): void => {
        if (managed || failed) return
        failed = true
        clearTimeout(timer)
        reject(new ManagedStartError(message))
      }
      const timer = setTimeout(() => fail(`no token line arrived on standard input within ${opts.timeoutMs ?? TOKEN_LINE_TIMEOUT_MS} ms`), opts.timeoutMs ?? TOKEN_LINE_TIMEOUT_MS)
      const ended = (): void => {
        if (managed) managed.onInputEnded()
        else fail('standard input ended before the token line; in managed mode the parent writes {"token":"…"} and keeps the pipe open')
      }
      input.on('data', (chunk: Buffer | string) => {
        // After the token line the pipe is only a lifeline: whatever else arrives is dropped
        if (managed || failed) return
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        const end = bytes.indexOf(0x0a)
        const part = end === -1 ? bytes : bytes.subarray(0, end)
        size += part.length
        if (size > TOKEN_LINE_MAX_BYTES) {
          fail(`the first line on standard input is longer than ${TOKEN_LINE_MAX_BYTES} bytes; expected {"token":"…"}`)
          return
        }
        chunks.push(part)
        if (end === -1) return
        const line = Buffer.concat(chunks).toString('utf8')
        chunks = []
        try {
          const token = parseTokenLine(line)
          clearTimeout(timer)
          managed = new Managed(token, opts)
          resolve(managed)
        } catch (e) {
          fail(errorText(e))
        }
      })
      input.on('end', ended)
      input.on('close', ended)
      // A broken pipe is the parent gone too
      input.on('error', ended)
    })
  }

  /**
   * What to do when the parent is gone: the normal shutdown, once the service is up. If the parent went before this
   * was set, fn runs at once.
   */
  onParentGone(fn: () => void): void {
    this.parentGone = fn
    if (this.gone) fn()
  }

  private onInputEnded(): void {
    if (this.gone) return
    this.gone = true
    this.log('standard input ended: the game server that started this brain is gone')
    this.parentGone()
  }

  /**
   * Tells the body where the panel listens, after each handshake. A body from before managed mode answers
   * unknown_method, which is fine: it has nobody to show the address to.
   */
  async announceReady(bridge: BridgeApi, name: string, panel: { host: string; port: number }): Promise<void> {
    try {
      await bridge.brainReady(name, panel)
    } catch (e) {
      if (e instanceof BridgeError && e.code === 'unknown_method') {
        if (!this.unknownMethodLogged) this.log('the body does not know brain.ready (it predates managed mode); carrying on without it')
        this.unknownMethodLogged = true
        return
      }
      // Disconnected meanwhile: the next handshake announces it again
      if (e instanceof BridgeError && e.code === 'disconnected') return
      this.log(`brain.ready failed: ${errorText(e)}`)
    }
  }
}
