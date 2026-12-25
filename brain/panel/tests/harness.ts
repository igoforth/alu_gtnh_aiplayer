// What the page tests share: a brain behind a stubbed fetch, the log's live stream fed by the test, and finding and
// using controls. Asking for something that is not there fails with its name.

import assert from 'node:assert/strict'
import { fireEvent } from '@testing-library/react'
import { afterEach, beforeEach, vi } from 'vitest'

export interface Request {
  method: string
  /** Without /api, with its query. */
  path: string
  body: unknown
}

/** A refusal as the brain sends it. */
export const refusal = (status: number, message: string, code = 'bad_request'): Response => Response.json({ error: { code, message } }, { status })

/**
 * Stubs fetch for every test in the file: `requests` holds what the page sent. A request is answered from `answers`
 * ("METHOD /path?query", "METHOD /path", then the same without the method, which is any method), else by `answer`.
 */
export function mockBrain({ otherwise = () => Response.json({}) }: { otherwise?: () => Response } = {}) {
  const brain = {
    requests: [] as Request[],
    answers: {} as Record<string, unknown>,
    answer: otherwise as (method: string, path: string, body: unknown) => Response | Promise<Response>,
    /** What the page sent, leaving out the reads. */
    writes: (): Request[] => brain.requests.filter((r) => r.method !== 'GET'),
    asked: (path: string, method = 'GET'): boolean => brain.requests.some((r) => r.path === path && r.method === method),
  }
  beforeEach(() => {
    brain.requests = []
    brain.answers = {}
    brain.answer = otherwise
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      const path = url.replace(/^\/api/, '')
      const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined
      brain.requests.push({ method, path, body })
      const bare = path.split('?')[0] ?? path
      const key = [`${method} ${path}`, `${method} ${bare}`, path, bare].find((k) => k in brain.answers)
      if (key === undefined) return brain.answer(method, path, body)
      const given = brain.answers[key]
      return given instanceof Response ? given.clone() : Response.json(given)
    })
  })
  afterEach(() => vi.unstubAllGlobals())
  return brain
}
export const notFound = (): Response => refusal(404, 'no', 'not_found')

/** The newest EventSource the page opened: entries are sent through it as the brain would. */
export class FakeEventSource {
  static readonly CLOSED = 2
  static last: FakeEventSource | null = null
  readyState = 1
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(readonly url: string) {
    FakeEventSource.last = this
  }
  static send(entry: object): void {
    FakeEventSource.last?.onmessage?.({ data: JSON.stringify(entry) })
  }
  close(): void {
    this.readyState = FakeEventSource.CLOSED
  }
}

/** Image, writing down the addresses asked for and loading nothing. */
export function stubImage(): string[] {
  const asked: string[] = []
  vi.stubGlobal(
    'Image',
    class {
      set src(value: string) {
        asked.push(value)
      }
    },
  )
  return asked
}

export const one = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T => {
  const el = root.querySelector<T>(selector)
  assert.ok(el, `nothing matches ${selector}`)
  return el
}
/** The text of the first match ('' without one), and of every match. */
export const text = (selector: string, root: ParentNode = document): string => root.querySelector(selector)?.textContent ?? ''
export const texts = (selector: string, root: ParentNode = document): string[] => [...root.querySelectorAll(selector)].map((el) => el.textContent ?? '')

export const input = (id: string): HTMLInputElement => one(`[id="${id}"]`)
export const type = (el: string | Element, value: string) => fireEvent.change(typeof el === 'string' ? input(el) : el, { target: { value } })
/** Submits the form this control is in. */
export const submit = (el: string | Element) => fireEvent.submit((typeof el === 'string' ? input(el) : el).closest('form') as HTMLFormElement)
export const buttonIn = (el: ParentNode, label: string): HTMLButtonElement => {
  const button = [...el.querySelectorAll('button')].find((b) => b.textContent === label)
  assert.ok(button, `no button "${label}"`)
  return button
}
