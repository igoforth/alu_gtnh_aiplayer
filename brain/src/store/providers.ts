// The model providers of a game server: which services there are, their keys, and the models saved under each. A squad
// keeps them once, in the folder its bots share (providers.json), so that a provider added on one bot's panel is
// there for all of them; each bot keeps for itself only which of them its lines use (config.json).
//
// Bots that had providers of their own from before bring them in the first time they start: what is the same service
// (kind, address, key, options) becomes one provider, the same model under it one model, and anything else is added
// beside what is there. Nothing is dropped, and what a bot had chosen is still what it has chosen.

import fs from 'node:fs'
import path from 'node:path'
import { SharedJson } from './json-file.ts'
import type { ModelConfig, StoredProvider } from './config.ts'
import { isRecord } from '../util.ts'

const FILE = 'providers.json'
const LOCK = 'providers.lock'
/** A lock older than this was left by a brain that stopped while it held it. */
const LOCK_STALE_MS = 15_000
const LOCK_WAIT_MS = 10_000

/** Where each provider and model a bot had is now: provider id → { id, models: model id → id }. */
export type ProviderMap = Map<string, { id: string; models: Map<string, string> }>

/** A value's JSON with its keys in order, so that two that hold the same compare equal. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (isRecord(value)) return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`
  return JSON.stringify(value) ?? 'null'
}

/** What makes two providers the same service: everything but their id, their name for people, and their models. */
function service(p: StoredProvider): string {
  const { id: _id, label: _label, models: _models, ...rest } = p
  return stable(rest)
}

/** What makes two models under one provider the same: everything but their id and their name for people. */
function settings(m: ModelConfig): string {
  const { id: _id, label: _label, ...rest } = m
  return stable(rest)
}

function freeId(wanted: string, taken: (id: string) => boolean): string {
  if (!taken(wanted)) return wanted
  for (let n = 2; ; n++) {
    const id = `${wanted.slice(0, 36)}_${n}`
    if (!taken(id)) return id
  }
}

/**
 * Brings one bot's providers into the shared ones. Returns the shared ones as they are afterwards (the same array
 * when nothing was added) and where each of the bot's is now.
 */
export function mergeProviders(shared: readonly StoredProvider[], own: readonly StoredProvider[]): { providers: StoredProvider[]; map: ProviderMap; changed: boolean } {
  const providers = shared.map((p) => ({ ...p, models: [...p.models] }))
  const map: ProviderMap = new Map()
  let changed = false
  for (const p of own) {
    const same = providers.find((s) => s.id === p.id && service(s) === service(p)) ?? providers.find((s) => service(s) === service(p))
    if (!same) {
      const id = freeId(p.id, (x) => providers.some((s) => s.id === x))
      providers.push({ ...structuredClone(p), id })
      map.set(p.id, { id, models: new Map(p.models.map((m) => [m.id, m.id])) })
      changed = true
      continue
    }
    const models = new Map<string, string>()
    for (const m of p.models) {
      const there = same.models.find((x) => x.id === m.id && settings(x) === settings(m)) ?? same.models.find((x) => settings(x) === settings(m))
      if (there) {
        models.set(m.id, there.id)
        continue
      }
      const id = freeId(m.id, (x) => same.models.some((s) => s.id === x))
      same.models.push({ ...structuredClone(m), id })
      models.set(m.id, id)
      changed = true
    }
    map.set(p.id, { id: same.id, models })
  }
  return { providers: changed ? providers : [...shared], map, changed }
}

/** A provider and model a bot had chosen, as they are called now; unchanged when the bot never had that provider. */
export function mapped(map: ProviderMap, providerId: string, modelId: string): { providerId: string; modelId: string } {
  const p = map.get(providerId)
  return p ? { providerId: p.id, modelId: p.models.get(modelId) ?? modelId } : { providerId, modelId }
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** The providers file of a shared folder. */
export class SharedProviders {
  private readonly file: SharedJson<StoredProvider[]>
  private readonly lock: string

  /** read brings what a file holds into valid providers (an absent file into none). */
  constructor(dir: string, read: (raw: unknown) => StoredProvider[]) {
    this.file = new SharedJson(path.join(dir, FILE), (raw) => read(isRecord(raw) ? raw.providers : undefined))
    this.lock = path.join(dir, LOCK)
  }

  /** The providers as the file has them now; the same array for as long as the file is unchanged. */
  get(): StoredProvider[] {
    return this.file.get()
  }

  set(providers: StoredProvider[]): void {
    this.file.set({ providers })
  }

  /**
   * Runs one read-and-write of the file with no other brain in the middle of its own: several start at the same
   * moment, each bringing providers in.
   */
  exclusively<T>(work: () => T): T {
    const until = Date.now() + LOCK_WAIT_MS
    for (;;) {
      try {
        fs.mkdirSync(this.lock)
        break
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        let age = 0
        try {
          age = Date.now() - fs.statSync(this.lock).mtimeMs
        } catch {
          continue
        }
        if (age > LOCK_STALE_MS || Date.now() > until) {
          fs.rmSync(this.lock, { recursive: true, force: true })
          continue
        }
        sleep(50)
      }
    }
    try {
      return work()
    } finally {
      fs.rmSync(this.lock, { recursive: true, force: true })
    }
  }
}
