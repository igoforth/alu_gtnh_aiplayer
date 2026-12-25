// Small JSON state files: one that this process alone writes (JsonFile), and one several brains share (SharedJson).

import { fileStamp, readJson, writeJsonAtomic } from './files.ts'

const DEFAULT_RETRY_MS = 5_000

/** A file that other processes write too: it is read again whenever it isn't as it was when last read or written here. */
export class SharedJson<T> {
  private readonly file: string
  private readonly parse: (raw: unknown) => T
  private value: T
  private stamp = ''

  constructor(file: string, parse: (raw: unknown) => T) {
    this.file = file
    this.parse = parse
    this.value = parse(undefined)
  }

  get(): T {
    const stamp = fileStamp(this.file)
    if (stamp !== this.stamp) {
      this.stamp = stamp
      this.value = this.parse(readJson(this.file))
    }
    return this.value
  }

  set(data: unknown): void {
    writeJsonAtomic(this.file, data)
    this.value = this.parse(data)
    this.stamp = fileStamp(this.file)
  }
}

/** Read once, then saved on every change (optionally throttled). */

export class JsonFile<T> {
  private readonly file: string
  private readonly throttleMs: number
  private readonly retryMs: number
  private value: T
  private timer: NodeJS.Timeout | undefined
  private dirty = false

  /**
   * parse is responsible for bringing whatever is on disk into a T (it receives undefined when the file doesn't
   * exist).
   */
  constructor(file: string, parse: (raw: unknown) => T, opts: { throttleMs?: number; retryMs?: number } = {}) {
    this.file = file
    this.throttleMs = opts.throttleMs ?? 0
    this.retryMs = opts.retryMs ?? DEFAULT_RETRY_MS
    this.value = parse(readJson(file))
  }

  get(): T {
    return this.value
  }

  set(value: T): void {
    this.value = value
    if (this.throttleMs <= 0) {
      writeJsonAtomic(this.file, this.value)
      return
    }
    this.dirty = true
    if (!this.timer) this.schedule(this.throttleMs)
  }

  private schedule(ms: number): void {
    this.timer = setTimeout(() => this.flushLater(), ms)
    this.timer.unref()
  }

  /**
   * Saving from the timer. When writing fails (disk full, no permission), the exception must not escape from the
   * timer and take the whole process down: keep the change and try again a little later.
   */
  private flushLater(): void {
    this.timer = undefined
    try {
      this.flush()
    } catch (e) {
      console.error(`[store] could not write ${this.file}, retrying in ${this.retryMs} ms: ${(e as Error).message}`)
      this.schedule(this.retryMs)
    }
  }

  /**
   * Writes any unsaved change right away. Has to be called before exiting. Throws when writing fails, and the change
   * still counts as unsaved.
   */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.dirty) {
      this.dirty = false
      try {
        writeJsonAtomic(this.file, this.value)
      } catch (e) {
        this.dirty = true
        throw e
      }
    }
  }
}
