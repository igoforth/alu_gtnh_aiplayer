// The brain's answers the Knowledge page's tests give, and a fetch that serves them.

import { afterAll, afterEach } from 'vitest'

/** Answers by path (without /api; a path with its query first, then without it). Requests are recorded. */
export interface MockApi {
  answers: Record<string, unknown>
  requests: { method: string; url: string; body: unknown }[]
  /** Answers that fail: path → [status, message]. */
  failures: Record<string, [number, string]>
}

/** Replaces fetch for the test file (and puts it back after); each test starts with no answers. */
export function mockApi(): MockApi {
  const api: MockApi = { answers: {}, requests: [], failures: {} }
  const saved = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    api.requests.push({ method: init?.method ?? 'GET', url, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) })
    const path = url.replace(/^\/api/, '')
    const bare = path.split('?')[0] ?? path
    const failure = api.failures[`${init?.method ?? 'GET'} ${path}`] ?? api.failures[`${init?.method ?? 'GET'} ${bare}`]
    if (failure) return new Response(JSON.stringify({ error: { code: 'bad_request', message: failure[1] } }), { status: failure[0] })
    const answer = api.answers[`${init?.method ?? 'GET'} ${path}`] ?? api.answers[path] ?? api.answers[bare]
    return answer === undefined
      ? new Response(JSON.stringify({ error: { code: 'not_found', message: 'no' } }), { status: 404 })
      : new Response(JSON.stringify(answer))
  }) as typeof fetch
  afterEach(() => {
    api.answers = {}
    api.failures = {}
    api.requests.length = 0
  })
  afterAll(() => {
    globalThis.fetch = saved
  })
  return api
}

export const methods = {
  available: true,
  entries: [
    { key: 'same:a', kind: 'same', use: '有序合成', over: '组装机', noTools: true, by: 'owner', at: Date.now(), why: '' },
    { key: 'part:plate:Steel', kind: 'part', prefix: 'plate', material: 'Steel', way: '卷板机', from: 'ingot', by: 'self', at: Date.now() },
  ],
}

export const guide = {
  '/guide': { available: true, pages: 1, books: [{ book: 'gregtech', title: 'GregTech', pages: 1, englishOnly: 0 }] },
  '/guide?book=gregtech': {
    available: true,
    pages: 1,
    books: [],
    book: 'gregtech',
    list: [{ path: 'gregtech:intro', book: 'gregtech', title: '入门', lang: 'zh_cn', english: true }],
  },
}

export const guidePage = (english: boolean) => ({
  path: 'gregtech:intro',
  book: 'gregtech',
  title: english ? 'Introduction' : '入门',
  lang: english ? 'en_us' : 'zh_cn',
  english: true,
  items: [],
  children: [],
  sections: [],
  text: english ? 'Welcome.' : '欢迎。',
})
