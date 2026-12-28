// OpenComputers computers, worked the way a player at the keyboard works one.
// Three tools shaped like the ones a coding model already knows: a shell (computer_shell), a text editor
// (computer_edit) and the screen with its keyboard (computer_screen).
// Looking is read straight from the server: the screen's text, the machine's state, the files on its disks. Everything
// that changes the computer goes through its keyboard as the bot's player: key presses, pastes, a file dropped onto
// the screen (computer.* in docs/PROTOCOL.md). The computer never says whether it took what was typed, so each
// tool reads the effect back from the screen or the disk and says plainly when there is none.
//
// The shell tool has no channel of its own either. It types a small script into /tmp, runs it with `source` with
// stdout and stderr sent to files, and reads those files from the server once a last file says the shell is back.
// The body does the waiting for that file (computer.wait answers once, when it is there); with a body from before that
// method the brain looks again and again instead. A command run with "background" is typed the same way and the call
// returns at once: the wait goes on here, outside any turn, and its outcome is handed to the line that started it.

import { BridgeError } from '../bridge/protocol.ts'
import type { BlockPos, ComputerDropResult, ComputerFacts, ComputerInputResult, ComputerScreen, ComputerWait } from '../bridge/protocol.ts'
import { N_, _, t } from '../i18n/agent.ts'
import { formatPos } from './format.ts'
import { answered, refusal, unlessRefused } from './refusals.ts'
import { arr, bool, int, must, num, obj, pos, str } from './schema.ts'
import { fail } from './types.ts'
import type { Tool, ToolContext, ToolResult } from './types.ts'
import { sleep } from '../util.ts'

/** Waits and names the tools use; tests shorten the waits and fix the names. */
export const computerSettings = {
  /** After a line is sent, before the next: a program that has just started must be the one to read it. */
  settleMs: 400,
  /** Between two looks at the disk or the screen while waiting, where the body cannot do the waiting. */
  pollMs: 250,
  /** The longest the body is asked to wait in one request; a longer wait asks again. */
  waitSliceMs: 30_000,
  /** How long a command run in the background is watched before its outcome is handed over as it stands. */
  backgroundMaxMs: 30 * 60_000,
  /** How long a written file may take to show on the disk. */
  writeWaitMs: 4000,
  /** How long a file typed into cat may stand still before the computer is taken to have stopped reading it. */
  promptWaitMs: 30_000,
  /** The longest one part of a typed file is waited for while it keeps growing. */
  pasteMaxMs: 10 * 60_000,
  /** How long a tool walks toward a computer's keyboard in all, and in one request slice. */
  walkWaitMs: 90_000,
  walkSliceMs: 4000,
  /** The part of a temporary file's name that tells one command from the next. */
  newId: (): string => Math.random().toString(36).slice(2, 6).padEnd(4, '0'),
}

export const SHELL_TIMEOUT_DEFAULT_SEC = 20
export const SHELL_TIMEOUT_MAX_SEC = 300
/** The largest file computer_edit reads whole or writes back. */
export const EDIT_MAX_BYTES = 262_144
/** What one dropped file carries at most (the mod's default limit). */
const DROP_MAX_BYTES = 65_536
const DROP_NAME_MAX = 128
/** One paste into cat: below the mod's 65,536 characters and the 1,024 signals its queue holds. */
const PASTE_MAX_CHARS = 60_000
const PASTE_MAX_LINES = 900
/** Text up to this long is typed key by key; longer text is pasted. */
const TYPE_MAX_CHARS = 120

/** What OpenComputers charges a file system for each file besides its bytes (the mod's default, and GTNH's). */
const FILE_COST = 512
/**
 * What a command needs free in /tmp besides its script: the five files it leaves there (script, stdout, stderr,
 * status, end), and room for some output.
 */
const TMP_ROOM = 5 * FILE_COST + 2048

// ── Commands left running in the background ──

interface BackgroundRun {
  id: string
  /** The command's first line, shortened. */
  command: string
}

/**
 * The commands this brain started in the background and has not collected yet, by bot and computer. While one is
 * here nothing else is typed into that computer's shell: not while it runs, and not while its files are collected.
 * It lives as long as the brain: after a restart the command still runs on the computer, unwatched.
 */
export const backgroundRuns = new Map<string, BackgroundRun>()

const runKey = (ctx: ToolContext, machineAt: BlockPos): string => `${ctx.botName}|${formatPos(machineAt)}`

function commandLabel(command: string): string {
  const first = command.split('\n').find((line) => line.trim() !== '')?.trim() ?? ''
  return first.length > 60 ? `${first.slice(0, 59)}…` : first
}

// ── Facts ──

/**
 * The directory an OpenOS shell prompt shows, when the last line on the screen is one: OpenOS's prompt is the host
 * name and a colon if it has one, the working directory, then " # ". Anything typed after it, or another program's
 * prompt, is not a shell waiting for a line.
 */
export function shellPrompt(lines: readonly string[]): { cwd: string } | undefined {
  let last = lines.length - 1
  while (last >= 0 && lines[last]!.trim() === '') last--
  if (last < 0) return undefined
  const found = /^(?:[^\s/:]+:)?(\/\S*) #$/.exec(lines[last]!.trimEnd())
  return found ? { cwd: found[1]! } : undefined
}

/** One sentence on what is at the position and whether it runs. */
export function stateLine(at: BlockPos, s: ComputerFacts & { keyboard?: boolean; width?: number; height?: number; hasScreen?: boolean }): string {
  const parts: string[] = []
  if (s.computer === false) {
    parts.push(s.block === 'keyboard' ? _('The keyboard at {{at}} is connected to no computer.', { at: formatPos(at) }) : _('The screen at {{at}} is connected to no computer.', { at: formatPos(at) }))
  } else {
    const where = formatPos(s.at ?? at)
    if (s.running === true) {
      parts.push(s.paused === true ? _('The computer at {{at}} is running, paused.', { at: where }) : _('The computer at {{at}} is running (up {{seconds}} s).', { at: where, seconds: Math.round(s.uptime ?? 0) }))
    } else {
      parts.push(_('The computer at {{at}} is switched off.', { at: where }))
    }
    if (s.error) parts.push(_('Its last error: {{error}}.', { error: s.error }))
  }
  if (s.hasScreen === false) parts.push(_('It has no screen connected.'))
  else if (s.width !== undefined && s.height !== undefined) {
    parts.push(
      s.keyboard === false
        ? _('Screen {{width}}x{{height}}, no keyboard attached: it takes no input.', { width: s.width, height: s.height })
        : _('Screen {{width}}x{{height}}, keyboard attached.', { width: s.width, height: s.height }),
    )
  }
  return parts.join(' ')
}

function screenText(s: ComputerScreen): string {
  if (s.hasScreen === false) return ''
  if (s.unreadable === true) return _('The screen could not be read: its resolution kept changing. Look again.')
  const lines = s.lines ?? []
  if (lines.length === 0) return s.on === false ? _('The screen is switched off.') : _('The screen is blank.')
  return `${_('Screen:')}\n${lines.join('\n')}`
}

function screenReport(at: BlockPos, s: ComputerScreen): string {
  return [stateLine(at, s), screenText(s)].filter(Boolean).join('\n')
}

/** Why something could not be done, with what the screen shows. */
const failSeeing = (why: string, at: BlockPos, s: ComputerScreen): ToolResult => fail(`${why}\n${screenReport(at, s)}`)

/** What a failed computer.* call means for the model, or undefined when it is not one of the known ways. */
function explain(e: unknown, acting: boolean): ToolResult | undefined {
  const reason = (why: string): string => (acting ? _('Nothing was sent: {{reason}}.', { reason: why }) : _('Not read: {{reason}}.', { reason: why }))
  return refusal({
    unknown_method: () => _('The body on the game server is older than computers: it cannot read or use OpenComputers computers.'),
    not_installed: (why) => _('No computer here can be used: {{reason}}.', { reason: why }),
    out_of_reach: (why) => _('Nothing was sent: {{reason}}. Walk there with go_to, then call this again.', { reason: why }),
    busy: () => _('Nothing was sent: a task of yours is running, and a computer is used while you have none. Wait for it to end (or cancel_task), then call this again.'),
    ...Object.fromEntries(['not_found', 'bad_request', 'too_large', 'denied', 'no_keyboard', 'no_screen', 'not_running', 'io_error', 'unreachable', 'stuck'].map((code) => [code, reason])),
  })(e)
}

const guarded = (acting: boolean, run: () => Promise<ToolResult>): Promise<ToolResult> => answered(run, (e) => explain(e, acting))

const HELPER_ONLY_LOOKS = N_('Not done: a helper only looks, and this would type at the computer. Leave it to the work line.')

/**
 * The screen as it is when a line is about to be typed into the shell: the machine running, a screen with a keyboard,
 * and a shell prompt on its last line. Otherwise why not, with what the screen shows.
 */
async function atPrompt(ctx: ToolContext, at: BlockPos): Promise<{ cwd: string; machineAt: BlockPos } | ToolResult> {
  const s = await ctx.bridge.computerScreen(ctx.botName, at)
  const why =
    s.computer === false
      ? _('no computer is connected here')
      : s.running !== true
        ? _('the computer is switched off (to switch it on, sneak and right-click its case with an empty hand: use_item with sneak)')
        : s.hasScreen === false
          ? _('the computer has no screen')
          : s.keyboard === false
            ? _('no keyboard is attached to its screen')
            : undefined
  if (why) return failSeeing(_('Nothing was typed: {{why}}.', { why }), at, s)
  const busy = backgroundRuns.get(runKey(ctx, s.at ?? at))
  if (busy) {
    return failSeeing(_('Nothing was typed: the command you left running in the background on this computer ({{id}}: {{command}}) has not ended, and its shell takes nothing else until it has. Its outcome comes to you by itself. computer_screen shows its screen; ctrl+alt+c there ends it.', { id: busy.id, command: busy.command }), at, s)
  }
  const prompt = shellPrompt(s.lines ?? [])
  if (!prompt) {
    return failSeeing(_('Nothing was typed: the last line on the screen is not an OpenOS shell prompt (a path, then " #"), so a program may be running or something is half typed. Use computer_screen to see to it (ctrl+c interrupts a program), then call this again.'), at, s)
  }
  return { cwd: prompt.cwd, machineAt: s.at ?? at }
}

// ── Files, read from the server ──

interface WholeFile {
  text: string
  size: number
  /** False when the file is longer than what was read. */
  whole: boolean
  utf8: boolean
}

const noSuchFile = (e: BridgeError): boolean => e.code === 'not_found' && /^no such file/.test(e.message)

/** A file's text, read in parts; undefined when there is no such file. */
async function readWhole(ctx: ToolContext, at: BlockPos, path: string, maxBytes = EDIT_MAX_BYTES): Promise<WholeFile | undefined> {
  let text = ''
  let offset = 0
  let utf8 = true
  for (;;) {
    const part = await unlessRefused(() => ctx.bridge.computerRead(ctx.botName, at, path, { offset, limit: 65_536 }), noSuchFile)
    if (!part) return undefined
    text += part.text ?? ''
    if (part.utf8 === false) utf8 = false
    const size = part.size ?? 0
    if (part.eof !== false || part.next === undefined || part.next <= offset) return { text, size, whole: true, utf8 }
    offset = part.next
    if (offset >= maxBytes) return { text, size, whole: false, utf8 }
  }
}

/** How a wait for a file ended. */
type WaitEnd = NonNullable<ComputerWait['reason']>

/** The promise's value, or undefined as soon as the signal aborts (the request itself is left to end on its own). */
function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T | undefined> {
  if (!signal) return promise
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.resolve(undefined)
  }
  return new Promise((resolve, reject) => {
    const stop = (): void => resolve(undefined)
    signal.addEventListener('abort', stop, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

/** The file's size on the disk; undefined when there is no such file. */
async function fileSize(ctx: ToolContext, at: BlockPos, path: string): Promise<number | undefined> {
  return unlessRefused(async () => (await ctx.bridge.computerRead(ctx.botName, at, path, { offset: 0, limit: 1 })).size ?? 0, noSuchFile)
}

/** What a failed look at a file says about the computer, when it says something: its chunk or its /tmp is gone. */
function goneAs(e: unknown): WaitEnd | undefined {
  if (!(e instanceof BridgeError) || e.code !== 'not_found') return undefined
  return /is not loaded/.test(e.message) ? 'unloaded' : 'stopped'
}

/**
 * Waits for a file of the computer: until it is there (with size: until it is exactly that many bytes), the computer
 * stops or is unloaded, or the time is up. The body waits, one request at a time; with a body that cannot, or that
 * has too many waiting, the brain looks at the disk every pollMs and at the machine every eighth look.
 */
async function waitForFile(ctx: ToolContext, at: BlockPos, path: string, waitMs: number, size?: number): Promise<WaitEnd> {
  const until = Date.now() + waitMs
  let body = true
  for (let look = 0; ; look++) {
    const left = until - Date.now()
    if (body) {
      try {
        const res = await unlessAborted(ctx.bridge.computerWait(ctx.botName, at, path, { timeoutMs: Math.max(0, Math.min(left, computerSettings.waitSliceMs)), ...(size !== undefined ? { size } : {}) }), ctx.signal)
        if (res?.reason !== undefined && res.reason !== 'timeout') return res.reason
      } catch (e) {
        const gone = goneAs(e)
        if (gone) return gone
        if (!(e instanceof BridgeError)) throw e
        if (e.code === 'unknown_method' || e.code === 'too_large') {
          body = false
          continue
        }
        // The connection dropped or the answer was lost: the wait goes on with the next request.
        if (e.code !== 'timeout' && e.code !== 'disconnected') throw e
        await sleep(computerSettings.pollMs)
      }
    } else {
      const end = await answered(async (): Promise<WaitEnd | undefined> => {
        const have = await fileSize(ctx, at, path)
        if (have !== undefined && (size === undefined || have === size)) return 'found'
        return look % 8 === 7 && (await ctx.bridge.computerScreen(ctx.botName, at)).running !== true ? 'stopped' : undefined
      }, goneAs)
      if (end) return end
      if (Date.now() < until && ctx.signal?.aborted !== true) await sleep(computerSettings.pollMs)
    }
    if (Date.now() >= until || ctx.signal?.aborted === true) return 'timeout'
  }
}

/**
 * Waits until the file on the disk reads as this text; the last thing read when it never does. waitMs is how long
 * the file may stand still: a computer reads a long paste a few lines a second and writes as it goes, so while the
 * file keeps growing the wait goes on (up to maxMs in all).
 */
async function readUntil(ctx: ToolContext, at: BlockPos, path: string, expected: string, waitMs: number, maxMs = waitMs): Promise<WholeFile | undefined> {
  const started = Date.now()
  let until = started + waitMs
  let grown = -1
  const size = Buffer.byteLength(expected, 'utf8')
  for (;;) {
    const end = await waitForFile(ctx, at, path, Math.max(0, until - Date.now()), size)
    const now = await readWhole(ctx, at, path)
    if (now && now.whole && now.text === expected) return now
    if (ctx.signal?.aborted === true) return now
    const bytes = now ? Buffer.byteLength(now.text, 'utf8') : 0
    if (bytes > grown) {
      // Still being written: it gets the time to stand still again, within the whole.
      grown = bytes
      until = Math.min(started + maxMs, Date.now() + waitMs)
    }
    if (Date.now() >= until) return now
    // The right size and other text (something else is being written there), or not there yet.
    if (end === 'found') await sleep(computerSettings.pollMs)
  }
}

/** Free and total bytes of the computer's /tmp; undefined when the body does not say. */
async function tmpSpace(ctx: ToolContext, at: BlockPos): Promise<{ free: number; total: number } | undefined> {
  const state = await unlessRefused(() => ctx.bridge.computerState(ctx.botName, at))
  const tmp = state?.filesystems?.find((fs) => fs.mount === '/tmp')
  return tmp?.used === undefined || tmp.total === undefined ? undefined : { free: Math.max(0, tmp.total - tmp.used), total: tmp.total }
}

/** What lies in the computer's /tmp; undefined when the body does not say. */
const tmpFiles = (ctx: ToolContext, at: BlockPos) => unlessRefused(() => ctx.bridge.computerList(ctx.botName, at, '/tmp', { limit: 200 }))

// ── Files, written at the keyboard ──

/** A path as a word of an OpenOS command line; undefined when the shell has no way to be given it. */
export function shellWord(path: string): string | undefined {
  if (/^[\w./+@%,-]+$/.test(path)) return path
  return /["$`\\\n\r*?;|&<>!']/.test(path) ? undefined : `"${path}"`
}

/** Text cut into pastes that each fit the computer's signal queue, at line ends. */
export function pasteChunks(text: string, maxLines = PASTE_MAX_LINES, maxChars = PASTE_MAX_CHARS): string[] {
  const chunks: string[] = []
  let current = ''
  let lines = 0
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    if (current !== '' && (lines + 1 > maxLines || current.length + line.length > maxChars)) {
      chunks.push(current)
      current = ''
      lines = 0
    }
    current += line
    lines++
  }
  if (current !== '') chunks.push(current)
  return chunks
}

/**
 * Types a file through `cat`: the command line, then the text pasted into cat's input, then Ctrl+D. A long file goes
 * in several parts, the later ones appended. The text must end with a line break: Ctrl+D drops a line left open.
 * After each part it waits for the disk to hold everything typed so far, which is the only sign that cat has read it
 * all and closed the file: a screen read too early still shows the prompt from before. Returns what the disk holds
 * at the end, or undefined when there is no such file.
 */
/** Sends keyboard input, walking up to the computer's keyboard first if the body supports walkMs. */
async function sendInput(ctx: ToolContext, at: BlockPos, input: { text?: string; paste?: string; keys?: string[] }): Promise<ComputerInputResult> {
  const until = Date.now() + computerSettings.walkWaitMs
  for (;;) {
    const slice = Math.max(1, Math.min(computerSettings.walkSliceMs, until - Date.now()))
    const res = await ctx.bridge.computerInput(ctx.botName, at, { ...input, walkMs: slice })
    if (res.walking === undefined) return res
    if (Date.now() >= until || ctx.signal?.aborted === true) {
      throw new BridgeError('stuck', `could not reach the computer's keyboard at ${formatPos(res.walking)}`)
    }
  }
}

/** Drops a file onto the computer's screen, walking up to its keyboard first if the body supports walkMs. */
async function sendDrop(ctx: ToolContext, at: BlockPos, name: string, content: string): Promise<ComputerDropResult> {
  const until = Date.now() + computerSettings.walkWaitMs
  for (;;) {
    const slice = Math.max(1, Math.min(computerSettings.walkSliceMs, until - Date.now()))
    const res = await ctx.bridge.computerDrop(ctx.botName, at, name, content, { walkMs: slice })
    if (res.walking === undefined) return res
    if (Date.now() >= until || ctx.signal?.aborted === true) {
      throw new BridgeError('stuck', `could not reach the computer's keyboard at ${formatPos(res.walking)}`)
    }
  }
}

async function typeIntoCat(ctx: ToolContext, at: BlockPos, word: string, path: string, text: string): Promise<WholeFile | undefined> {
  const first = await sendInput(ctx, at, { paste: `cat > ${word}\n` })
  // The body says how many signals the computer queues; a paste is one for each line.
  const maxLines = Math.max(16, Math.min(PASTE_MAX_LINES, (first.queue ?? 1024) - 24))
  const chunks = pasteChunks(text, maxLines)
  let typed = ''
  let now: WholeFile | undefined
  for (let i = 0; i < Math.max(1, chunks.length); i++) {
    if (i > 0) await sendInput(ctx, at, { paste: `cat >> ${word}\n` })
    await sleep(computerSettings.settleMs)
    const chunk = chunks[i]
    await sendInput(ctx, at, { ...(chunk ? { paste: chunk } : {}), keys: ['ctrl+d'] })
    typed += chunk ?? ''
    now = await readUntil(ctx, at, path, typed, computerSettings.promptWaitMs, computerSettings.pasteMaxMs)
    if (!now || now.text !== typed) return now
  }
  return now
}

/** The name a file dropped while the shell is in cwd must carry to land at path; undefined when it cannot. */
export function dropName(cwd: string, path: string): string | undefined {
  const base = cwd.endsWith('/') ? cwd : `${cwd}/`
  if (!path.startsWith(base)) return undefined
  const name = path.slice(base.length)
  if (name === '' || name.length > DROP_NAME_MAX) return undefined
  return name.split('/').every((part) => part !== '' && part !== '.' && part !== '..') ? name : undefined
}

function firstDifference(a: string, b: string): number {
  const la = a.split('\n')
  const lb = b.split('\n')
  let i = 0
  while (i < la.length && i < lb.length && la[i] === lb[i]) i++
  return i + 1
}

/**
 * Writes a whole file as a player and reads it back. Dropped onto the screen when the shell stands in a directory
 * above it and it fits (OpenOS writes a dropped file under the shell's directory, exactly as sent); otherwise typed
 * into cat, which always ends the last line.
 */
async function writeWhole(ctx: ToolContext, at: BlockPos, path: string, content: string): Promise<ToolResult> {
  const prompt = await atPrompt(ctx, at)
  if ('content' in prompt) return prompt
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > EDIT_MAX_BYTES) return fail(_('Nothing was written: the file would be {{bytes}} bytes, and at most {{max}} are written through a keyboard.', { bytes, max: EDIT_MAX_BYTES }))

  const name = dropName(prompt.cwd, path)
  if (name !== undefined && bytes <= DROP_MAX_BYTES) {
    if (await unlessRefused(async () => { await sendDrop(ctx, at, name, content); return true }, (e) => e.code === 'too_large' || e.code === 'bad_request')) {
      const now = await readUntil(ctx, at, path, content, computerSettings.writeWaitMs)
      if (now && now.whole && now.text === content) {
        return { content: _('Wrote {{path}} ({{bytes}} bytes) by dropping the file onto the screen. Read back from the disk, it matches.', { path, bytes }) }
      }
      // A drop that left nothing, or something else, says why only on the screen; typing it is the other way.
      const s = await ctx.bridge.computerScreen(ctx.botName, at)
      if (!shellPrompt(s.lines ?? [])) {
        return failSeeing(_('The file was dropped onto the screen, but {{path}} on the disk is not what was sent, and the shell prompt is gone.', { path }), at, s)
      }
    }
  }

  const word = shellWord(path)
  if (word === undefined) return fail(_('Nothing was written: {{path}} has characters an OpenOS command line cannot carry, and the shell is not in a directory above it to drop the file into. cd there first (computer_shell), then call this again.', { path }))
  const expected = content.endsWith('\n') || content === '' ? content : `${content}\n`
  const now = await typeIntoCat(ctx, at, word, path, expected)
  if (now && now.whole && now.text === expected) {
    const added = expected === content ? '' : ` ${_('A line break was added at the end: typing into cat cannot leave the last line open.')}`
    return { content: `${_('Wrote {{path}} ({{bytes}} bytes) by typing it into cat. Read back from the disk, it matches.', { path, bytes: Buffer.byteLength(expected, 'utf8') })}${added}` }
  }
  const s = await ctx.bridge.computerScreen(ctx.botName, at)
  const what = !now
    ? _('The text was typed at the keyboard, but there is no {{path}} on the disk.', { path })
    : _('The text was typed at the keyboard, but {{path}} on the disk is not what was sent: {{have}} bytes there, {{sent}} sent, first difference at line {{line}}.', {
        path,
        have: now.size,
        sent: Buffer.byteLength(expected, 'utf8'),
        line: firstDifference(now.text, expected),
      })
  const stuck = shellPrompt(s.lines ?? []) ? '' : ` ${_('The shell prompt did not come back; ctrl+d or ctrl+c with computer_screen ends what is still reading.')}`
  return failSeeing(`${what}${stuck}`, at, s)
}

// ── computer_screen ──

export const computerScreen: Tool = {
  name: 'computer_screen',
  description: N_(
    'The text on the screen of an OpenComputers computer and whether it runs. With "text" or "keys": walks into reach if needed and types at its keyboard first (text, then keys). For what computer_shell cannot do: answering a program, ctrl+c to interrupt one, ctrl+alt+c to kill it. Details: computers manual.',
  ),
  inputSchema: obj({
    at: must(pos(N_('Its case, screen or keyboard.'))),
    text: str(N_('Typed as it is; no Enter is added.'), { maxLength: 4000 }),
    keys: arr(N_('Pressed in order, e.g. enter, ctrl+c, ctrl+d, up, tab.'), str(undefined, { maxLength: 24 }), { max: 32 }),
  }),
  run: (ctx: ToolContext, i: { at: BlockPos; text?: string; keys?: string[] }) => {
    const typing = (i.text !== undefined && i.text !== '') || (i.keys?.length ?? 0) > 0
    return guarded(typing, async () => {
      const lines: string[] = []
      if (typing) {
        if (ctx.helper !== undefined) return fail(t(HELPER_ONLY_LOOKS))
        const text = i.text ?? ''
        const pasted = text.length > TYPE_MAX_CHARS
        const sent = await sendInput(ctx, i.at, {
          ...(text === '' ? {} : pasted ? { paste: text } : { text }),
          ...(i.keys && i.keys.length > 0 ? { keys: i.keys } : {}),
        })
        const what: string[] = []
        if (text !== '') what.push(pasted ? _('{{chars}} characters pasted', { chars: text.length }) : _('{{chars}} characters typed', { chars: text.length }))
        if (sent.sent?.keys?.length) what.push(_('keys {{keys}}', { keys: sent.sent.keys.join(', ') }))
        lines.push(_('Handed to the keyboard: {{what}}. Whether the computer took it shows only on the screen.', { what: what.join(_('; ')) }))
        await sleep(computerSettings.settleMs)
      }
      const s = await ctx.bridge.computerScreen(ctx.botName, i.at)
      lines.push(screenReport(i.at, s))
      return { content: lines.join('\n'), data: s }
    })
  },
}

// ── computer_shell ──

export interface ShellFiles {
  script: string
  out: string
  err: string
  status: string
  done: string
  all: string
}

export function shellFiles(id: string): ShellFiles {
  const base = `/tmp/alu-${id}`
  return { script: `${base}.sh`, out: `${base}.out`, err: `${base}.err`, status: `${base}.rc`, done: `${base}.end`, all: `${base}.*` }
}

/**
 * The script a command runs from: its lines, then one that writes the status the shell holds for the last of them.
 * `source` runs each line as a command line of its own, so a redirect on `source` catches everything they print.
 */
export function shellScript(command: string, files: ShellFiles): string {
  const lines = command
    .replace(/\r/g, '')
    .split('\n')
    .filter((line) => line.trim() !== '')
  return `${[...lines, `echo $? > ${files.status}`].join('\n')}\n`
}

/** The line typed at the prompt. The second command runs whatever the first did, and tells that the shell is back. */
export function shellRunLine(files: ShellFiles): string {
  return `source ${files.script} > ${files.out} 2> ${files.err} < /dev/null; echo 1 > ${files.done}\n`
}

/** The status the script wrote; undefined when the file is missing or holds no number. */
export function shellStatus(text: string | undefined): number | undefined {
  const found = /^\s*(-?\d+)\s*$/.exec(text ?? '')
  return found ? Number(found[1]) : undefined
}

function shellReport(parts: { status?: number; out?: WholeFile; err?: WholeFile }, head: string): string {
  const section = (label: string, f: WholeFile | undefined): string[] => {
    if (!f || f.text === '') return [_('{{label}}: (nothing)', { label })]
    const cut = f.whole ? '' : ` ${_('(cut: the file is {{size}} bytes)', { size: f.size })}`
    return [`${label}:${cut}`, f.text.replace(/\n$/, '')]
  }
  return [head, ...section('stdout', parts.out), ...section('stderr', parts.err)].join('\n')
}

/** Why there is no room in /tmp for a command, when there is none. */
async function noRoom(ctx: ToolContext, at: BlockPos, script: string): Promise<string | undefined> {
  const space = await tmpSpace(ctx, at)
  const need = Buffer.byteLength(script, 'utf8') + TMP_ROOM
  if (!space || space.free >= need) return undefined
  const lines = [
    _('Nothing was typed: /tmp on the computer has {{free}} of {{total}} bytes free, and the command needs about {{need}} there: its script and the files that catch its output and report its end (each file costs {{cost}} bytes besides what is in it). Without that room it could not report back.', { ...space, need, cost: FILE_COST }),
  ]
  const tmp = await tmpFiles(ctx, at)
  if (tmp) {
    const own = (tmp.entries ?? []).filter((entry) => entry.name.startsWith('alu-'))
    const bytes = own.reduce((sum, entry) => sum + FILE_COST + (entry.size ?? 0), 0)
    lines.push(
      own.length > 0
        ? _('/tmp holds {{total}} files; {{count}} of them are left from earlier commands of this tool (/tmp/alu-*, {{bytes}} bytes with their cost). rm what is no longer needed, then call this again.', { total: tmp.total ?? own.length, count: own.length, bytes })
        : _('/tmp holds {{total}} files, none of them this tool\'s. rm what is no longer needed, then call this again.', { total: tmp.total ?? 0 }),
    )
  }
  return lines.join(' ')
}

/**
 * Removes a command's temporary files by typing rm, and sees that it happened. Typing needs the shell at its prompt
 * and the bot within reach with no task running; when it cannot be typed the files stay, and the sentence returned
 * says so and why. Empty when they are gone.
 */
async function removeFiles(ctx: ToolContext, at: BlockPos, files: ShellFiles): Promise<string> {
  const left = (why: string): string => _('The temporary files {{files}} were left behind ({{why}}); /tmp is small, so rm them when you are at its keyboard and the shell is free.', { files: files.all, why })
  try {
    const s = await ctx.bridge.computerScreen(ctx.botName, at)
    if (!shellPrompt(s.lines ?? [])) return left(_('the shell is not at an empty prompt'))
    await ctx.bridge.computerInput(ctx.botName, at, { paste: `rm ${files.all}\n` })
  } catch (e) {
    if (!(e instanceof BridgeError)) throw e
    return left(e.code === 'out_of_reach' ? _('you are no longer within reach of its keyboard') : e.code === 'busy' ? _('a task of yours is running, and nothing is typed meanwhile') : e.message)
  }
  const prefix = files.script.slice('/tmp/'.length, -'sh'.length)
  const until = Date.now() + computerSettings.writeWaitMs
  for (;;) {
    await sleep(computerSettings.pollMs)
    if (!(await tmpFiles(ctx, at))?.entries?.some((entry) => entry.name.startsWith(prefix))) return ''
    if (Date.now() >= until || ctx.signal?.aborted === true) return _('The temporary files {{files}} are still there; rm them when the shell is free.', { files: files.all })
  }
}

/**
 * Waits for a command that was typed to end, for at most waitMs, and tells how it went: the status, stdout and
 * stderr once the shell is back, or why there are none.
 */
async function shellOutcome(ctx: ToolContext, at: BlockPos, files: ShellFiles, waitMs: number): Promise<ToolResult> {
  const end = await waitForFile(ctx, at, files.done, waitMs)
  if (end === 'unloaded') {
    return fail(_('The computer is no longer loaded (nobody is near it and nothing keeps its chunk loaded): the command stands still with it until someone is near again, and its files cannot be read meanwhile. The temporary files {{files}} are still there.', { files: files.all }))
  }
  if (end === 'stopped') {
    const s = await ctx.bridge.computerScreen(ctx.botName, at)
    return failSeeing(_('The computer stopped while the command ran; what it printed went with /tmp.'), at, s)
  }
  const out = await readWhole(ctx, at, files.out, 131_072)
  const err = await readWhole(ctx, at, files.err, 131_072)
  const printed = { ...(out ? { out } : {}), ...(err ? { err } : {}) }
  const data = { stdout: out?.text ?? '', stderr: err?.text ?? '' }
  const space = await tmpSpace(ctx, at)
  const spaceLeft = space ? _('{{free}} of {{total}} bytes free', space) : undefined

  let head = ''
  let recorded = true
  if (end === 'timeout') {
    // No file says the shell is back. It is back all the same when its prompt shows, which is what a full /tmp
    // looks like: the file could not be written.
    const s = await ctx.bridge.computerScreen(ctx.botName, at)
    const full = space !== undefined && space.free < FILE_COST ? _('/tmp is full ({{left}})', { left: spaceLeft ?? '' }) : /not enough space/i.test((s.lines ?? []).join('\n')) ? _('the screen says "not enough space"') : undefined
    if (!shellPrompt(s.lines ?? [])) {
      const seconds = Math.round(waitMs / 1000)
      const still = full
        ? _('Not back at the prompt after {{seconds}} s, and {{full}}: what the command prints from here on is lost, and its end cannot be recorded while /tmp has no room, so only the screen tells whether it still runs. ctrl+c with computer_screen asks it to stop, ctrl+alt+c ends it. Its output so far is below. The temporary files {{files}} stay until you rm them or the computer restarts.', { seconds, full, files: files.all })
        : _('Still running after {{seconds}} s; it was left running. ctrl+c with computer_screen interrupts it (ctrl+alt+c kills it). Its output so far is below; the shell writes in blocks, so the latest may be missing. The temporary files {{files}} stay until you rm them or the computer restarts.', { seconds, files: files.all })
      return { content: `${shellReport(printed, still)}\n${screenReport(at, s)}`, isError: true, data: { finished: false, ...data } }
    }
    // The prompt comes back after the file is written: one that is there now was written as the time ran out.
    if ((await fileSize(ctx, at, files.done)) !== undefined) return shellOutcome(ctx, at, files, 0)
    recorded = false
    head = full
      ? _('The command ended, but its end could not be recorded: {{full}}. stdout and stderr below may be cut short for the same reason.', { full })
      : _('The shell is back at its prompt, but the command did not record its end (it was ended from the keyboard, or the line was cut short).')
  }

  const status = shellStatus((await readWhole(ctx, at, files.status, 64))?.text)
  const reported =
    status !== undefined
      ? _('Exit status the shell reported: {{status}}.', { status })
      : recorded
        ? _('The shell came back without reporting a status: the script stopped before its last line.')
        : _('No exit status was recorded either.')
  head = head === '' ? reported : `${head} ${reported}`
  const cut = recorded && space !== undefined && space.free < FILE_COST ? `\n${_('/tmp ran full while the command ran ({{left}}): stdout or stderr above may be cut short.', { left: spaceLeft ?? '' })}` : ''
  const left = await removeFiles(ctx, at, files)
  return {
    content: `${shellReport(printed, head)}${cut}${left === '' ? '' : `\n${left}`}`,
    data: { finished: true, ...(status !== undefined ? { status } : {}), ...data },
  }
}

/**
 * Follows a command left running in the background to its end and hands its outcome to the line that started it.
 * Nothing here belongs to a turn any more: whatever goes wrong becomes the outcome.
 */
async function followInBackground(ctx: ToolContext, at: BlockPos, key: string, run: BackgroundRun, files: ShellFiles, deliver: (text: string) => void): Promise<void> {
  let outcome: string
  try {
    outcome = (await shellOutcome(ctx, at, files, computerSettings.backgroundMaxMs)).content
  } catch (e) {
    const told = explain(e, false)
    outcome = _('It could no longer be followed: {{reason}} Whether it ended is not known; computer_screen shows its screen. The temporary files {{files}} may still be there.', { reason: told?.content ?? (e instanceof Error ? e.message : String(e)), files: files.all })
  } finally {
    backgroundRuns.delete(key)
  }
  deliver(`${_('The command you left running in the background on the computer at {{at}} ({{id}}: {{command}}) has an outcome:', { at: formatPos(at), id: run.id, command: run.command })}\n${outcome}`)
}

export const computerShell: Tool = {
  name: 'computer_shell',
  description: N_(
    'Run a command line in the OpenOS shell of an OpenComputers computer, typed at its keyboard (walking into reach first if needed): gives stdout, stderr and the exit status the shell reported. Only at a shell prompt, while no task runs. A program that draws on the screen or waits for keys needs computer_screen. OpenOS is not bash: read the computers manual first.',
  ),
  inputSchema: obj({
    at: must(pos(N_('Its case, screen or keyboard.'))),
    command: must(str(N_('Several lines run one after the other.'), { maxLength: 4000 })),
    timeout: num(N_('Seconds to wait (default 20); then it is left running.'), { min: 1, max: SHELL_TIMEOUT_MAX_SEC }),
    background: bool(N_('Return at once; the outcome wakes you.')),
  }),
  run: (ctx: ToolContext, i: { at: BlockPos; command: string; timeout?: number; background?: boolean }) =>
    guarded(true, async () => {
      if (ctx.helper !== undefined) return fail(t(HELPER_ONLY_LOOKS))
      if (i.background === true && !ctx.background) return fail(_('Nothing was typed: only the work line can be woken by a command left in the background. Run it without background.'))
      const at = i.at
      const prompt = await atPrompt(ctx, at)
      if ('content' in prompt) return prompt
      const files = shellFiles(computerSettings.newId())
      const script = shellScript(i.command, files)
      const full = await noRoom(ctx, at, script)
      if (full !== undefined) return fail(full)

      const written = await typeIntoCat(ctx, at, files.script, files.script, script)
      if (!written || written.text !== script) {
        const s = await ctx.bridge.computerScreen(ctx.botName, at)
        return failSeeing(_('The command was not run: its script did not arrive in {{script}} as typed (is /tmp full, or did the computer drop input?).', { script: files.script }), at, s)
      }

      await sendInput(ctx, at, { paste: shellRunLine(files) })
      if (i.background !== true || !ctx.background) return shellOutcome(ctx, at, files, Math.round((i.timeout ?? SHELL_TIMEOUT_DEFAULT_SEC) * 1000))

      const id = files.script.slice('/tmp/alu-'.length, -'.sh'.length)
      const run: BackgroundRun = { id, command: commandLabel(i.command) }
      const key = runKey(ctx, prompt.machineAt)
      backgroundRuns.set(key, run)
      const deliver = ctx.background.start(_('the command {{id}} left running on the computer at {{at}}', { id, at: formatPos(prompt.machineAt) }))
      // The turn's signal ends with the turn; the command does not.
      const { signal: _turn, ...outside } = ctx
      void followInBackground(outside, at, key, run, files, deliver)
      return {
        content: _(
          'Typed, and left running in the background as {{id}}. When it ends, its exit status, stdout and stderr come to you by themselves and wake you (after {{minutes}} min at the latest, with what there is by then). Until then this computer\'s shell takes nothing else from computer_shell or computer_edit. computer_screen shows its screen; ctrl+alt+c there ends the command.',
          { id, minutes: Math.round(computerSettings.backgroundMaxMs / 60_000) },
        ),
        data: { finished: false, background: true, id },
      }
    }),
}

// ── computer_edit ──

/** Text with line numbers, as a text editor tool shows it; range is [first, last], last -1 meaning the end. */
export function numbered(text: string, range?: readonly number[]): { text: string; lines: number } | { error: string } {
  const lines = text === '' ? [] : text.replace(/\n$/, '').split('\n')
  let first = 1
  let last = lines.length
  if (range !== undefined) {
    if (range.length !== 2 || !Number.isInteger(range[0]) || !Number.isInteger(range[1])) return { error: _('view_range is two whole numbers: [first, last], last -1 for the end.') }
    first = range[0]!
    last = range[1] === -1 ? lines.length : range[1]!
    if (first < 1 || first > Math.max(1, lines.length) || last < first) return { error: _('view_range [{{first}}, {{last}}] is outside the file, which has {{lines}} lines.', { first: range[0]!, last: range[1]!, lines: lines.length }) }
    last = Math.min(last, lines.length)
  }
  const width = String(last).length
  return { text: lines.slice(first - 1, last).map((line, n) => `${String(first + n).padStart(width)}\t${line}`).join('\n'), lines: lines.length }
}

function occurrences(text: string, part: string): number[] {
  const at: number[] = []
  for (let from = text.indexOf(part); from >= 0; from = text.indexOf(part, from + Math.max(1, part.length))) at.push(from)
  return at
}

const lineOf = (text: string, index: number): number => text.slice(0, index).split('\n').length

interface EditInput {
  at: BlockPos
  command: 'view' | 'create' | 'str_replace' | 'insert'
  path: string
  file_text?: string
  old_str?: string
  new_str?: string
  insert_line?: number
  view_range?: number[]
}

async function view(ctx: ToolContext, i: EditInput): Promise<ToolResult> {
  let file: WholeFile | undefined
  try {
    file = await readWhole(ctx, i.at, i.path)
  } catch (e) {
    if (!(e instanceof BridgeError) || e.code !== 'bad_request' || !/is a directory/.test(e.message)) throw e
    const listing = await ctx.bridge.computerList(ctx.botName, i.at, i.path, { limit: 200 })
    const entries = (listing.entries ?? []).map((entry) => (entry.dir === true ? `${entry.name}/` : `${entry.name}  ${entry.size ?? 0}`))
    const more = (listing.more ?? 0) > 0 ? `\n${_('… and {{more}} more.', { more: listing.more ?? 0 })}` : ''
    return { content: `${_('{{path}} is a directory with {{total}} entries (files with their size in bytes):', { path: i.path, total: listing.total ?? entries.length })}\n${entries.join('\n')}${more}`, data: listing }
  }
  if (!file) return fail(_('There is no file {{path}} on the computer.', { path: i.path }))
  const shown = numbered(file.text, i.view_range)
  if ('error' in shown) return fail(shown.error)
  const notes: string[] = []
  if (!file.utf8) notes.push(_('Its bytes are not valid UTF-8 text: what could not be read as text shows as �.'))
  if (!file.whole) notes.push(_('Only its first {{max}} bytes were read.', { max: EDIT_MAX_BYTES }))
  const head = _('{{path}}: {{bytes}} bytes, {{lines}} lines.', { path: i.path, bytes: file.size, lines: shown.lines })
  return { content: [[head, ...notes].join(' '), shown.text].filter((part) => part !== '').join('\n'), data: { size: file.size, lines: shown.lines } }
}

/** The file as it must be to be edited: there, all of it read, and text. */
async function editable(ctx: ToolContext, i: EditInput): Promise<WholeFile | ToolResult> {
  const file = await readWhole(ctx, i.at, i.path)
  if (!file) return fail(_('There is no file {{path}} on the computer.', { path: i.path }))
  if (!file.utf8) return fail(_('Not edited: {{path}} is not valid UTF-8 text, and writing it back as text would change it.', { path: i.path }))
  if (!file.whole) return fail(_('Not edited: {{path}} is {{bytes}} bytes, and at most {{max}} are written through a keyboard.', { path: i.path, bytes: file.size, max: EDIT_MAX_BYTES }))
  return file
}

export const computerEdit: Tool = {
  name: 'computer_edit',
  description: N_(
    'View or edit a file on an OpenComputers computer, with the commands of a text editor tool. view reads from its disk (a directory is listed). create, str_replace (old_str must occur exactly once) and insert walk into reach if needed, write the whole file back through the keyboard at a shell prompt, then read it back to confirm.',
  ),
  inputSchema: obj({
    at: must(pos(N_('Its case, screen or keyboard.'))),
    command: must(str(undefined, { enum: ['view', 'create', 'str_replace', 'insert'] })),
    path: must(str(N_('Absolute, e.g. /home/a.lua.'), { maxLength: 200 })),
    file_text: { type: 'string', description: N_('create: the whole file.') },
    old_str: str(N_('str_replace: the text to replace.')),
    new_str: { type: 'string', description: N_('What replaces it, or the text to insert.') },
    insert_line: int(N_('insert: after this line (0: at the top).'), { min: 0 }),
    view_range: arr(N_('view: [first, last] line; -1 is the end.'), { type: 'integer' }, { min: 2, max: 2 }),
  }),
  run: (ctx: ToolContext, i: EditInput) =>
    guarded(i.command !== 'view', async () => {
      if (!i.path.startsWith('/')) return fail(_('path must be absolute, starting with /.'))
      if (i.command === 'view') return view(ctx, i)
      if (ctx.helper !== undefined) return fail(t(HELPER_ONLY_LOOKS))
      if (i.command === 'create') {
        if (i.file_text === undefined) return fail(_('create needs file_text: the whole content of the file.'))
        return writeWhole(ctx, i.at, i.path, i.file_text)
      }
      if (i.command === 'str_replace') {
        if (i.old_str === undefined) return fail(_('str_replace needs old_str: the text to replace.'))
        const file = await editable(ctx, i)
        if ('content' in file) return file
        const found = occurrences(file.text, i.old_str)
        if (found.length === 0) return fail(_('Nothing was changed: old_str does not occur in {{path}}. It must match the file exactly, spaces and line breaks included.', { path: i.path }))
        if (found.length > 1) {
          return fail(_('Nothing was changed: old_str occurs {{count}} times in {{path}} (lines {{lines}}). Give more of the text around the one you mean, so that it occurs once.', { count: found.length, path: i.path, lines: found.map((index) => lineOf(file.text, index)).join(', ') }))
        }
        const index = found[0]!
        const written = await writeWhole(ctx, i.at, i.path, file.text.slice(0, index) + (i.new_str ?? '') + file.text.slice(index + i.old_str.length))
        return written.isError === true ? written : { content: `${_('Replaced the text at line {{line}} of {{path}}.', { line: lineOf(file.text, index), path: i.path })} ${written.content}` }
      }
      if (i.insert_line === undefined || i.new_str === undefined) return fail(_('insert needs insert_line and new_str.'))
      const file = await editable(ctx, i)
      if ('content' in file) return file
      const lines = file.text === '' ? [] : file.text.replace(/\n$/, '').split('\n')
      if (i.insert_line > lines.length) return fail(_('Nothing was changed: insert_line {{line}} is beyond the end of {{path}}, which has {{lines}} lines.', { line: i.insert_line, path: i.path, lines: lines.length }))
      lines.splice(i.insert_line, 0, ...i.new_str.replace(/\n$/, '').split('\n'))
      const written = await writeWhole(ctx, i.at, i.path, `${lines.join('\n')}\n`)
      return written.isError === true ? written : { content: `${_('Inserted after line {{line}} of {{path}}.', { line: i.insert_line, path: i.path })} ${written.content}` }
    }),
}
