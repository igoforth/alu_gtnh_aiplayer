// Which world the game server has loaded, and where what belongs to one world is kept.
//
// The body gives every save an id that stays with it (hello.worldId; AIPLAYER_WORLD_ID for a brain the mod starts).
// What a bot knows about one world lives in a folder of that world:
//   <bot's data directory>/worlds/<world id>/   memory, to-do list, reminders and watchers, both lines' histories and
//                                                state, the chat record, helpers
//   <squad's folder>/worlds/<world id>/          the base's methods (with its locations and setups), and the world's
//                                                name and rules (world-settings.ts)
// Everything else (config, identity, skins, usage, logs, manuals, the feedback book, production plans, designs) is
// the same in every world and stays where it was. Each store is wholly one or the other, so a world is a folder and
// going to another world is opening another folder: nothing is moved, and coming back finds everything as it was.
//
// A body from before world ids reports none. Then nothing here applies and every file stays directly in the data
// directory, as it always was.
//
// Adoption: the first start that knows the world's id finds files directly in the data directory. They belong to
// that world and are moved into its folder (adoptWorldData), once per directory.

import fs from 'node:fs'
import path from 'node:path'
import { isRecord } from '../util.ts'
import { FILE_MODE, ensureDir, readJson, writeJsonAtomic } from './files.ts'

export interface World {
  /** The id the body keeps inside the save. */
  id: string
  /** The save's name, for people to read. */
  name?: string
}

/** What of a bot's own data directory belongs to one world. */
export const BOT_WORLD_ENTRIES: readonly string[] = [
  'memory.json',
  'todo.json',
  'watchers.json',
  'reminders.json',
  'history.json',
  'talk-history.json',
  'agent-state.json',
  'talk-state.json',
  'lines-state.json',
  'chat-log.json',
  'helpers-state.json',
  'helpers',
  // A bot without a squad keeps the base's methods in its own directory
  'methods.json',
]
/** What of a squad's folder belongs to one world. */
export const SHARED_WORLD_ENTRIES: readonly string[] = ['methods.json']

const WORLDS = 'worlds'
const ADOPTED = 'adopted.json'
const ADOPTING = 'adopting.json'
const BACKUP = 'adoption-backup'
const LOCK = '.adopt.lock'
const RECORD = 'world.json'
/** A lock this old was left by a brain that died holding it (moving the files takes seconds at most). */
const LOCK_STALE_MS = 10 * 60_000
const LOCK_WAIT_MS = 2 * 60_000
const WORLD_NAME_MAX = 120

// The id becomes a folder name: only what the body makes (a UUID) is taken
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const isWorldId = (v: unknown): v is string => typeof v === 'string' && ID.test(v)

/** A world from what the body reported (the hello result, server.info, the environment); undefined when it gave none. */
export function worldOf(id: unknown, name?: unknown): World | undefined {
  const text = typeof id === 'string' ? id.trim().toLowerCase() : ''
  if (!isWorldId(text)) return undefined
  const label = typeof name === 'string' ? name.trim().slice(0, WORLD_NAME_MAX) : ''
  return { id: text, ...(label ? { name: label } : {}) }
}

/** The world the mod told the brain it started (AIPLAYER_WORLD_ID, AIPLAYER_WORLD_NAME). */
export const worldFromEnv = (env: NodeJS.ProcessEnv): World | undefined => worldOf(env.AIPLAYER_WORLD_ID, env.AIPLAYER_WORLD_NAME)

/** How a world is called when talking about it: its name, or the start of its id when the body gave no name. */
export const worldLabel = (world: World): string => world.name ?? world.id.slice(0, 8)

/** The folder of one world inside a data directory. */
export const worldDir = (base: string, id: string): string => path.join(base, WORLDS, id)

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const sleep = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/**
 * Runs fn while this process holds the directory's adoption lock. Several brains of a squad start at the same moment
 * and all look at the squad's folder: one moves the files, the others wait and then find it done.
 */
function locked<T>(dir: string, fn: () => T, waitMs: number): T {
  const lock = path.join(dir, LOCK)
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx', FILE_MODE)
      fs.writeSync(fd, String(process.pid))
      fs.closeSync(fd)
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      const s = fs.statSync(lock, { throwIfNoEntry: false })
      let holder = Number.NaN
      try {
        holder = Number(fs.readFileSync(lock, 'utf8'))
      } catch {
        /* released just now, or not written yet */
      }
      // The holder is gone (its pid is free), or the file is too old to belong to anyone still moving files. A file
      // whose pid has not been written yet is younger than a moment and is left alone
      const dead = Number.isInteger(holder) && holder > 0 && !alive(holder) && s !== undefined && Date.now() - s.mtimeMs > 50
      if (s && (dead || Date.now() - s.mtimeMs > LOCK_STALE_MS)) fs.rmSync(lock, { force: true })
      else if (Date.now() > deadline) throw new Error(`another brain has held ${lock} for too long; remove the file if no brain is starting`)
      else sleep(20)
    }
  }
  try {
    return fn()
  } finally {
    fs.rmSync(lock, { force: true })
  }
}

export interface Adoption {
  /** The world the directory's old files went to: the one given, or the one an interrupted adoption had begun for. */
  id: string
  /** The files and folders this call moved. Empty when it was done before, or there was nothing to move. */
  moved: string[]
}

/** The world a directory's files from before worlds were adopted into; undefined while that has not happened. */
export function adoptedWorld(base: string): string | undefined {
  const file = path.join(base, WORLDS, ADOPTED)
  if (!fs.existsSync(file)) return undefined
  const raw = readJson(file)
  return isRecord(raw) && isWorldId(raw.id) ? raw.id : undefined
}

/**
 * Moves what a data directory holds from before worlds into the folder of the world it belongs to: the one the
 * server has loaded at the first start that knows a world id. Done once per directory, and nothing is lost on the way:
 *   1. which world it is for is written down first (adopting.json), so a start after a crash finishes the move into
 *      the same world, whatever world is loaded by then;
 *   2. every entry is copied to worlds/adoption-backup/ before it is moved, and that copy stays;
 *   3. each entry is moved by a rename, which either happened or did not; one whose target already exists is left
 *      where it is;
 *   4. adopted.json marks the directory as done; from then on files that appear directly in it are not touched.
 * The whole of it runs under the directory's lock.
 */
export function adoptWorldData(base: string, world: World, entries: readonly string[], opts: { now?: number; log?: (message: string) => void; lockWaitMs?: number } = {}): Adoption {
  const worlds = path.join(base, WORLDS)
  // Read without the lock first: this is what every start after the first finds
  const before = adoptedWorld(base)
  if (before) return { id: before, moved: [] }
  ensureDir(worlds)
  return locked(
    worlds,
    () => {
      const already = adoptedWorld(base)
      if (already) return { id: already, moved: [] }
      const intentFile = path.join(worlds, ADOPTING)
      const begun = readJson(intentFile)
      const resumed = isRecord(begun) && isWorldId(begun.id) ? begun.id : undefined
      const id = resumed ?? world.id
      const present = entries.filter((name) => fs.existsSync(path.join(base, name)))
      if (!resumed) writeJsonAtomic(intentFile, { id, at: opts.now ?? Date.now() })
      const moved: string[] = []
      if (present.length > 0) {
        const backup = path.join(worlds, BACKUP)
        const target = worldDir(base, id)
        ensureDir(backup)
        ensureDir(target)
        for (const name of present) {
          const from = path.join(base, name)
          const kept = path.join(backup, name)
          if (!fs.existsSync(kept)) {
            // A copy cut short by a crash must not pass for the backup: it gets its name only when complete
            const partial = `${kept}.partial`
            fs.rmSync(partial, { recursive: true, force: true })
            fs.cpSync(from, partial, { recursive: true })
            fs.renameSync(partial, kept)
          }
          const to = path.join(target, name)
          if (fs.existsSync(to)) {
            opts.log?.(`${from} stays where it is: ${to} already exists`)
            continue
          }
          fs.renameSync(from, to)
          moved.push(name)
        }
      }
      writeJsonAtomic(path.join(worlds, ADOPTED), { id, at: opts.now ?? Date.now(), moved })
      fs.rmSync(intentFile, { force: true })
      if (moved.length > 0) opts.log?.(`moved ${moved.join(', ')} from ${base} into ${worldDir(base, id)} (a copy is in ${path.join(worlds, BACKUP)})`)
      return { id, moved }
    },
    opts.lockWaitMs ?? LOCK_WAIT_MS,
  )
}

export interface KnownWorld extends World {
  firstSeenAt: number
  lastSeenAt: number
}

/** What a bot is to be told about having come to a different world. */
export interface WorldChange {
  /** The world it is in now. */
  world: World
  /** The world its previous session was in. */
  from: World
  /** Whether it has been in this world before (its notes from then are back) or starts here with nothing. */
  beenHere: boolean
  /** The lines that have not been told yet. */
  lines: ('talk' | 'work')[]
}

interface RecordFile {
  current?: string
  worlds: Record<string, { name?: string; firstSeenAt: number; lastSeenAt: number }>
  /** A change of world the lines have not been told about yet. */
  untold?: { from: string; beenHere: boolean; lines: ('talk' | 'work')[] }
}

/**
 * A bot's own record of the worlds it has been in (world.json in its data directory, which is not of any one world):
 * which one its last session was in, and whether it still has to be told that this one is another.
 */
export class WorldRecord {
  private readonly file: string
  private state: RecordFile = { worlds: {} }

  constructor(dataDir: string) {
    this.file = path.join(dataDir, RECORD)
    const raw = readJson(this.file)
    if (!isRecord(raw)) return
    if (isRecord(raw.worlds)) {
      for (const [id, v] of Object.entries(raw.worlds)) {
        if (!isWorldId(id) || !isRecord(v)) continue
        this.state.worlds[id] = {
          ...(typeof v.name === 'string' && v.name ? { name: v.name } : {}),
          firstSeenAt: typeof v.firstSeenAt === 'number' ? v.firstSeenAt : 0,
          lastSeenAt: typeof v.lastSeenAt === 'number' ? v.lastSeenAt : 0,
        }
      }
    }
    if (isWorldId(raw.current) && this.state.worlds[raw.current]) this.state.current = raw.current
    if (isRecord(raw.untold) && isWorldId(raw.untold.from) && this.state.worlds[raw.untold.from]) {
      const lines = Array.isArray(raw.untold.lines) ? (['talk', 'work'] as const).filter((line) => (raw.untold as { lines: unknown[] }).lines.includes(line)) : []
      if (lines.length > 0) this.state.untold = { from: raw.untold.from, beenHere: raw.untold.beenHere === true, lines }
    }
  }

  private worldOf(id: string): World {
    const name = this.state.worlds[id]?.name
    return { id, ...(name ? { name } : {}) }
  }

  /** The world the last session was in. */
  current(): World | undefined {
    return this.state.current ? this.worldOf(this.state.current) : undefined
  }

  known(): KnownWorld[] {
    return Object.entries(this.state.worlds)
      .map(([id, v]) => ({ id, ...(v.name ? { name: v.name } : {}), firstSeenAt: v.firstSeenAt, lastSeenAt: v.lastSeenAt }))
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
  }

  /**
   * This session is in this world. When the last one was in another, that is kept as still to be told (a change the
   * lines were never told about keeps the world it started from).
   */
  enter(world: World, now: number): void {
    const seen = this.state.worlds[world.id]
    const previous = this.state.current
    if (previous !== undefined && previous !== world.id) {
      const from = this.state.untold?.from ?? previous
      if (from === world.id) delete this.state.untold
      else this.state.untold = { from, beenHere: seen !== undefined, lines: ['talk', 'work'] }
    }
    const name = world.name ?? seen?.name
    this.state.worlds[world.id] = { ...(name ? { name } : {}), firstSeenAt: seen?.firstSeenAt ?? now, lastSeenAt: now }
    this.state.current = world.id
    this.save()
  }

  /** The change of world the lines still have to be told about. */
  untold(): WorldChange | undefined {
    const { untold, current } = this.state
    if (!untold || !current) return undefined
    return { world: this.worldOf(current), from: this.worldOf(untold.from), beenHere: untold.beenHere, lines: [...untold.lines] }
  }

  /** This line has been told (both, when none is given). */
  told(line?: 'talk' | 'work'): void {
    const untold = this.state.untold
    if (!untold) return
    untold.lines = line ? untold.lines.filter((l) => l !== line) : []
    if (untold.lines.length === 0) delete this.state.untold
    this.save()
  }

  private save(): void {
    writeJsonAtomic(this.file, this.state)
  }
}

export interface OpenedWorld {
  /** The world the stores are opened for; undefined when the body reports none (everything is kept as one). */
  world: World | undefined
  /** Where this bot's files of this world are: its folder of the world, or the data directory itself without one. */
  botDir: string
  /** The same for what the squad shares. */
  sharedDir: string
  /** Whether this world is the one the squad's files from before worlds went to. */
  adoptedHere: boolean
  record: WorldRecord
}

/**
 * Called once at startup, before any store is opened: adopts what the directories hold from before worlds, notes
 * the world in the bot's record, and says where this world's files are.
 * world is what the body reported; without it the world of the last session is used when there was one (the game
 * server cannot be reached yet), and with neither the directories are used as they are.
 */
export function openWorld(opts: { dataDir: string; sharedDir: string; world: World | undefined; now?: number; log?: (message: string) => void }): OpenedWorld {
  const record = new WorldRecord(opts.dataDir)
  const now = opts.now ?? Date.now()
  const world = opts.world ?? record.current()
  if (!world) return { world: undefined, botDir: opts.dataDir, sharedDir: opts.sharedDir, adoptedHere: false, record }
  const log = opts.log !== undefined ? { log: opts.log } : {}
  const own = path.resolve(opts.dataDir) === path.resolve(opts.sharedDir)
  const shared = own ? undefined : adoptWorldData(opts.sharedDir, world, SHARED_WORLD_ENTRIES, { now, ...log })
  const adopted = adoptWorldData(opts.dataDir, world, BOT_WORLD_ENTRIES, { now, ...log })
  // The files this directory held belong to the world they were adopted into. When that is not the world loaded now
  // (the move was cut short and the server came back with another world), the last session was in that one
  if (adopted.moved.length > 0 && adopted.id !== world.id && record.current() === undefined) record.enter({ id: adopted.id }, now)
  if (opts.world) record.enter(opts.world, now)
  const botDir = worldDir(opts.dataDir, world.id)
  const sharedDir = worldDir(opts.sharedDir, world.id)
  ensureDir(botDir)
  ensureDir(sharedDir)
  return { world, botDir, sharedDir, adoptedHere: (shared ?? adopted).id === world.id, record }
}
