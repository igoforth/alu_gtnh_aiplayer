// The setup for tests of the panel server: every part it needs on one data directory, with stubs for the agent and the
// model services, and a client that sends requests as fetch does in the panel's pages.

import path from 'node:path'
import { BridgeApi } from '../src/bridge/api.ts'
import { DesignWorkspace } from '../src/design/index.ts'
import { PanelServer } from '../src/panel/server.ts'
import type { PanelDeps } from '../src/panel/server.ts'
import { ActivityLog } from '../src/store/activity-log.ts'
import { ConfigStore } from '../src/store/config.ts'
import { FeedbackStore } from '../src/store/feedback.ts'
import { HistoryStore } from '../src/store/history.ts'
import { ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import { UsageStore } from '../src/store/usage.ts'
import { DEFAULT_MANUALS_DIR, FakeGame } from './agent-harness.ts'
import { testEnd } from './helpers.ts'

/** What a panel server is made from: `overrides` replaces the parts the test is about. */
export function panelDeps(dir: string, overrides: Partial<PanelDeps> = {}): PanelDeps {
  const config = overrides.config ?? new ConfigStore(dir)
  return {
    config,
    memory: new MemoryStore(dir, () => config.get().bot.limits.memoryMaxChars),
    usage: new UsageStore(dir),
    log: new ActivityLog(),
    history: new HistoryStore(dir),
    manuals: new ManualStore(DEFAULT_MANUALS_DIR, path.join(dir, 'manuals')),
    design: new DesignWorkspace({ dataDir: dir }),
    feedback: new FeedbackStore(dir),
    icons: false,
    bridge: new BridgeApi(new FakeGame()),
    bridgeStatus: () => ({ state: 'connected', address: '127.0.0.1:1' }),
    agent: {
      handleEvent: () => {},
      status: () => ({ busy: false, pending: 0, background: 0, botOnline: true, trackedTasks: [] }),
      ownCancel: async (fn) => fn(),
      stopRoutine: () => true,
    },
    reminders: { list: () => [], remove: () => false },
    testConnection: async (p) => ({ ok: true, durationMs: 1, model: p.model, reply: 'pong' }),
    listModels: async () => ({ ok: true, models: [] }),
    ...overrides,
  }
}

/** Starts a panel server on a port of its own and closes it when the test ends. */
export async function startPanel(deps: PanelDeps): Promise<{ panel: PanelServer; port: number; origin: string }> {
  const panel = new PanelServer(deps)
  const { port } = await panel.listen('127.0.0.1', 0)
  testEnd.register(() => panel.close())
  return { panel, port, origin: `http://127.0.0.1:${port}` }
}

/**
 * Sends requests as fetch does in the panel's pages: with the session cookie, and for writes with an Origin of the
 * same site. `origin` is asked for each time, because a panel that restarts has another port.
 */
export function panelClient(origin: () => string, password: () => string) {
  let cookie = ''
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${origin()}${route}`, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(method !== 'GET' ? { origin: origin(), 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    let json: any
    try {
      json = JSON.parse(text)
    } catch {
      json = undefined
    }
    return { status: res.status, json, text, headers: res.headers }
  }
  const login = async () => {
    const res = await call('POST', '/api/login', { password: password() })
    if (res.status !== 200) throw new Error(`login: ${res.status} ${res.text}`)
    cookie = res.headers.getSetCookie()[0]!.split(';')[0]!
    return res
  }
  return { call, login, cookie: () => cookie, setCookie: (value: string) => (cookie = value) }
}
