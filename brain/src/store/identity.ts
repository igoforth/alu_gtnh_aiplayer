// A squad member the game server keeps as a stored identity (docs/SQUAD.md): the mod creates the member's data
// directory with an identity.json in it and starts the brain there. This turns that file into the brain's own config.
//   - First start (no config.json yet): the config is made from the leader's (AIPLAYER_SEED_FROM names its data
//     directory): model providers with their keys, which model each line uses, owners, language, the server's name and
//     rules, limits and wake settings; plus the identity's own name, job, speaking style and skin. The keys go from file
//     to file on this machine and never over the Bridge.
//   - Later starts: what identity.json says about job, speaking style and skin (its `pending` part first) is taken
//     over when it differs from what was last taken from that file. What the owner changes on the member's panel
//     therefore stays until the identity itself is changed again.
// identity.json is the mod's: it is only read here. What was taken from it is remembered in identity-applied.json.

import fs from 'node:fs'
import path from 'node:path'
import { isRecord } from '../util.ts'
import { JOB_MAX_CHARS, STYLE_MAX_CHARS, defaultConfig, isAccountName, isValidPlayerName, normalizeConfig } from './config.ts'
import type { BotSkin, BrainConfig } from './config.ts'
import { readJson, writeJsonAtomic } from './files.ts'

export const IDENTITY_FILE = 'identity.json'
const APPLIED_FILE = 'identity-applied.json'

/** The three things an identity says about a member besides its name. */
type Field = 'job' | 'style' | 'skin'
const FIELDS: readonly Field[] = ['job', 'style', 'skin']
type Taken = Record<Field, string>

/** What the mod wrote about this member. */
export interface Identity {
  id: string
  name: string
  /** job, style and skin as they are from the next start on: `pending` over the identity's own. */
  wanted: Taken
  /** The same without `pending`. */
  own: Taken
}

export type SkinAnswer = { ok: true; skin: BotSkin } | { ok: false; reason: string; detail?: string }

export interface SeedOptions {
  dataDir: string
  /** The leader's data directory (AIPLAYER_SEED_FROM); without it a new member starts with no model set up. */
  seedFrom?: string
  /** Asks Mojang for an account's skin (panel/skin.ts). */
  lookUpSkin(account: string): Promise<SkinAnswer>
  log(message: string): void
}

export interface SeedOutcome {
  /** The config was made by this call. */
  seeded: boolean
  /** Which of job, style and skin were taken from identity.json by this call. */
  applied: Field[]
}

function text(raw: unknown, max: number): string {
  return typeof raw === 'string' ? raw.trim().slice(0, max) : ''
}

function taken(raw: Record<string, unknown>, base?: Taken): Taken {
  const has = (key: Field): boolean => typeof raw[key] === 'string' || raw[key] === null
  return {
    job: has('job') ? text(raw.job, JOB_MAX_CHARS) : (base?.job ?? ''),
    style: has('style') ? text(raw.style, STYLE_MAX_CHARS) : (base?.style ?? ''),
    skin: has('skin') ? text(raw.skin, 16) : (base?.skin ?? ''),
  }
}

/** identity.json of a data directory; undefined when there is none, or it names no one. */
export function readIdentity(dataDir: string): Identity | undefined {
  const raw = readJson(path.join(dataDir, IDENTITY_FILE))
  if (!isRecord(raw)) return undefined
  const id = typeof raw.id === 'string' ? raw.id : ''
  const name = typeof raw.name === 'string' && isValidPlayerName(raw.name.trim()) ? raw.name.trim() : isValidPlayerName(id) ? id : ''
  if (name === '') return undefined
  const own = taken(raw)
  return { id, name, own, wanted: isRecord(raw.pending) ? taken(raw.pending, own) : own }
}

/**
 * Makes a managed member's config on its first start, and takes over what its identity says differently since. Does
 * nothing in a data directory without identity.json. Call it before the config is opened.
 */
export async function seedIdentity(opts: SeedOptions): Promise<SeedOutcome> {
  const identity = readIdentity(opts.dataDir)
  if (!identity) return { seeded: false, applied: [] }
  const configFile = path.join(opts.dataDir, 'config.json')
  const appliedFile = path.join(opts.dataDir, APPLIED_FILE)
  const seeded = !fs.existsSync(configFile)

  // A member that ran before identities were kept has a config and nothing remembered: what its identity says by
  // itself counts as taken, so only a change asked for since (`pending`) is
  const before = readJson(appliedFile)
  const remembered: Taken = seeded ? { job: '', style: '', skin: '' } : isRecord(before) ? taken(before) : identity.own
  const changed = FIELDS.filter((field) => identity.wanted[field] !== remembered[field])
  if (!seeded && changed.length === 0) {
    if (!isRecord(before)) writeJsonAtomic(appliedFile, remembered)
    return { seeded: false, applied: [] }
  }

  // The skin is a copy of the account's signed textures: when Mojang cannot be asked now, the next start asks again
  let skin: BotSkin | null | undefined
  const now: Taken = { ...remembered }
  if (changed.includes('skin')) {
    const account = identity.wanted.skin
    if (account === '') skin = null
    else if (!isAccountName(account)) opts.log(`the skin "${account}" of ${identity.name} is not the name of a Minecraft account; it keeps the skin it has`)
    else {
      const found = await opts.lookUpSkin(account)
      if (found.ok) skin = found.skin
      else opts.log(`could not get the skin of the account ${account} for ${identity.name} (${found.reason}${found.detail ? `: ${found.detail}` : ''}); it keeps the skin it has, and the next start asks again`)
    }
    // A name that is no account is not asked about again
    if (skin !== undefined || !isAccountName(account)) now.skin = account
  }
  for (const field of ['job', 'style'] as const) if (changed.includes(field)) now[field] = identity.wanted[field]
  const applied = changed.filter((field) => field !== 'skin' || skin !== undefined)

  if (seeded) {
    const config = defaultConfig()
    const leaderFile = opts.seedFrom ? path.join(opts.seedFrom, 'config.json') : undefined
    const leader = leaderFile !== undefined ? readJson(leaderFile) : undefined
    if (isRecord(leader)) inherit(config, normalizeConfig(leader))
    else opts.log(`${leaderFile ?? 'AIPLAYER_SEED_FROM'} gives no config to start ${identity.name} from: it starts with no model set up, to be chosen on its panel`)
    config.bot.name = identity.name
    config.bot.job = identity.wanted.job
    config.bot.systemPrompt = identity.wanted.style
    config.bot.skin = skin ?? null
    // Its process running means it was summoned: it comes into the game
    config.bot.wantOnline = true
    writeJsonAtomic(configFile, config)
    opts.log(`made the config of ${identity.name} from ${isRecord(leader) ? `the leader's (${leaderFile})` : 'the defaults'}`)
  } else {
    // Only these entries are touched: the rest of the file stays as the brain last wrote it
    const raw = readJson(configFile)
    if (!isRecord(raw)) return { seeded: false, applied: [] }
    const bot = isRecord(raw.bot) ? raw.bot : {}
    if (applied.includes('job')) bot.job = identity.wanted.job
    if (applied.includes('style')) bot.systemPrompt = identity.wanted.style
    if (skin !== undefined) bot.skin = skin
    raw.bot = bot
    writeJsonAtomic(configFile, raw)
    if (applied.length > 0) opts.log(`took over ${applied.join(', ')} of ${identity.name} from ${IDENTITY_FILE}`)
  }
  writeJsonAtomic(appliedFile, now)
  return { seeded, applied }
}

/** What a new member has from its leader. Its panel's password and its own state are not among it. */
function inherit(config: BrainConfig, leader: BrainConfig): void {
  config.providers = structuredClone(leader.providers)
  config.activeProviderId = leader.activeProviderId
  config.activeModelId = leader.activeModelId
  config.talkProviderId = leader.talkProviderId
  config.talkModelId = leader.talkModelId
  config.helperProviderId = leader.helperProviderId
  config.helperModelId = leader.helperModelId
  config.bot.owners = [...leader.bot.owners]
  config.bot.language = leader.bot.language
  config.bot.environment = { ...leader.bot.environment }
  config.bot.limits = { ...leader.bot.limits }
  config.bot.wake = { ...leader.bot.wake }
}
