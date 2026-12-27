// The Agent SDK, loaded when a Claude Code session is first started and not with the adapter's module: a brain
// that runs without the SDK installed starts as usual, and only using Claude Code needs it. A working tree has it
// in node_modules; a packaged brain does not carry it and gets it as an add-on (addon.ts), downloaded once.

import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ADDONS_FILE, AddonError, addonPlatform, addonsDir, ensureAgentSdk, installedAgentSdk, readAddons } from './addon.ts'
import type { EnsureOptions } from './addon.ts'
import { LlmError } from './errors.ts'
import type { QueryFn } from './claude-code.ts'
import { errorText, isRecord } from '../util.ts'

const PACKAGE = '@anthropic-ai/claude-agent-sdk'

export interface SdkSource {
  /** Imports the SDK the way an installed package is imported. */
  importInstalled?: () => Promise<unknown>
  /** addons.json of a packaged brain. */
  addonsFile?: string
  env?: NodeJS.ProcessEnv
  platform?: string
  fetch?: typeof fetch
  log?: (line: string) => void
}

function queryOf(sdk: unknown, where: string): QueryFn {
  if (!isRecord(sdk) || typeof sdk.query !== 'function') throw new AddonError(`${where} is not the Claude Agent SDK: it exports no query()`)
  return sdk.query as QueryFn
}

/**
 * The SDK's query(): the installed package's when there is one, else the add-on's, installed first when it is not
 * there yet. The add-on's query() starts the Claude Code executable that came with it, unless the options name one
 * (AIPLAYER_CLAUDE_CODE_PATH).
 */
export async function loadSdkQuery(source: SdkSource = {}): Promise<QueryFn> {
  let missing: unknown
  try {
    return queryOf(await (source.importInstalled ?? (() => import('@anthropic-ai/claude-agent-sdk')))(), PACKAGE)
  } catch (e) {
    // Only "there is no such package" sends us to the add-on; an installed SDK that fails to load says so itself
    if (!isRecord(e) || e.code !== 'ERR_MODULE_NOT_FOUND' || !errorText(e).includes(PACKAGE)) throw e
    missing = e
  }
  const file = source.addonsFile ?? ADDONS_FILE
  let options: EnsureOptions
  try {
    options = { addons: readAddons(file), dir: addonsDir(source.env) }
  } catch (e) {
    if (isRecord((e as Error).cause) && ((e as Error).cause as { code?: unknown }).code === 'ENOENT') {
      throw new AddonError(`${PACKAGE} is not installed (run pnpm install in the brain's directory), and this is not a packaged brain, which would fetch it by its ${file}`, { cause: missing })
    }
    throw e
  }
  if (source.platform !== undefined) options.platform = source.platform
  if (source.fetch) options.fetch = source.fetch
  if (source.log) options.log = source.log
  const installed = await ensureAgentSdk(options)
  const query = queryOf(await import(pathToFileURL(installed.entry).href), installed.entry)
  return (params) => query({ ...params, options: { ...params.options, pathToClaudeCodeExecutable: params.options?.pathToClaudeCodeExecutable ?? installed.executable } })
}

let loading: Promise<QueryFn> | undefined

/**
 * The SDK's query(). Everyone who asks while it is being loaded (or downloaded) waits for the same load; when it
 * fails it is tried again on the next use.
 */
export function sdkQuery(): Promise<QueryFn> {
  loading ??= loadSdkQuery().catch((e) => {
    loading = undefined
    throw new LlmError('bad_request', `the Claude Agent SDK (${PACKAGE}) could not be loaded, so Claude Code cannot be used: ${errorText(e)}`, { cause: e })
  })
  return loading
}

/**
 * The Claude Code executable the brain's sessions run: the one AIPLAYER_CLAUDE_CODE_PATH names, else the one beside an
 * installed SDK, else the add-on's. With `install`, a packaged brain that has no add-on yet fetches it first; without,
 * undefined when there is none yet.
 */
export async function claudeCodeExecutable(opts: { install?: boolean; env?: NodeJS.ProcessEnv; addonsFile?: string; log?: (line: string) => void } = {}): Promise<string | undefined> {
  const env = opts.env ?? process.env
  if (env.AIPLAYER_CLAUDE_CODE_PATH) return env.AIPLAYER_CLAUDE_CODE_PATH
  const platform = addonPlatform()
  const name = platform.startsWith('win32-') ? 'claude.exe' : 'claude'
  try {
    // The platform's package is installed beside the SDK's own
    const beside = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.resolve(PACKAGE)))), `claude-agent-sdk-${platform}`, name)
    if (existsSync(beside)) return beside
  } catch {
    /* no installed SDK: a packaged brain */
  }
  let target: { addons: ReturnType<typeof readAddons>; dir: string }
  try {
    target = { addons: readAddons(opts.addonsFile ?? ADDONS_FILE), dir: addonsDir(env) }
  } catch {
    return undefined
  }
  const have = installedAgentSdk(target)
  if (have || !opts.install) return have?.executable
  return (await ensureAgentSdk({ ...target, ...(opts.log ? { log: opts.log } : {}) })).executable
}
