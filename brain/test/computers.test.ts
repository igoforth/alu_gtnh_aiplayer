// OpenComputers computers: the three tools the work line gets for one (computer_shell, computer_edit,
// computer_screen). The entry points are the tools; the game is a fake server that answers computer.* by method name,
// and behind it a small stand-in for an OpenOS computer: a shell prompt, `cat >` reading pasted lines until Ctrl+D,
// `source` running a script with its output sent to files, `rm`, and a file dropped onto the screen landing in the
// shell's directory, and a /tmp that charges for every file and takes no more once it is full. It does what the
// OpenOS source says those do; nothing here has run against a real computer. The stand-in answers computer.wait only
// when a test asks for it (serveWait), so the other tests run as against a body from before that method.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'vitest'
import { BridgeApi } from '../src/bridge/api.ts'
import { BridgeError } from '../src/bridge/protocol.ts'
import { backgroundRuns, computerEdit, computerScreen, computerSettings, computerShell, dropName, numbered, pasteChunks, shellFiles, shellPrompt, shellRunLine, shellScript, shellStatus, shellWord } from '../src/tools/computers.ts'
import { HELPER_TOOLS, QUERY_TOOLS, TALK_TOOLS, WORK_TOOLS } from '../src/tools/index.ts'
import type { ToolContext, ToolResult } from '../src/tools/types.ts'
import { FakeGame, makeAgent, modelCalls, reply } from './agent-harness.ts'
import { waitFor } from './helpers.ts'

type Json = Record<string, unknown>
const AT = { x: 4, y: 64, z: 9 }

/** What a command of the stand-in prints and returns; 'hang' never comes back. */
type Outcome = { out?: string; err?: string; status?: number } | 'hang'

class FakeComputer {
  running = true
  error: string | undefined
  keyboard = true
  reach = true
  installed = true
  cwd = '/home'
  /** Rows above the prompt. */
  shown: string[] = []
  /** Typed after the prompt and not yet entered. */
  pending = ''
  files = new Map<string, string>([['/home/hello.lua', 'print("hi")\nprint("bye")\n']])
  commands = new Map<string, Outcome>()
  /** Whether a dropped file reaches the disk. */
  dropWrites = true
  /** Changes what cat writes, to stand for input the computer lost. */
  garble: ((text: string) => string) | undefined
  /** When above 0, cat writes a typed file one line at a time, this long apart. */
  slowCatMs = 0
  /** Whether the computer's chunk is loaded. */
  loaded = true
  /** What /tmp holds at most, each file costing 512 bytes besides its text. */
  tmpTotal = 65_536
  private cat: { path: string; append: boolean; text: string } | undefined
  private hung: { out: string; err: string; status: string; done: string } | undefined
  readonly ran: string[] = []
  private readonly game: FakeGame

  constructor(game: FakeGame) {
    this.game = game
    game.handlers['computer.state'] = () => this.guard(() => ({ block: 'computer', computer: true, at: AT, running: this.running, filesystems: [{ address: 'abc', used: 4096, total: 1_048_576, mount: '/mnt/abc', root: true }, ...(this.running ? [{ address: 'tmp', used: this.tmpUsed(), total: this.tmpTotal, mount: '/tmp' }] : [])] }))
    game.handlers['computer.screen'] = () => this.guard(() => this.screen())
    game.handlers['computer.read'] = (p) => this.guard(() => this.read(p))
    game.handlers['computer.list'] = (p) => this.guard(() => this.list(p))
    game.handlers['computer.input'] = (p) => this.guard(() => this.input(p))
    game.handlers['computer.drop'] = (p) => this.guard(() => this.drop(p))
  }

  private guard<T>(run: () => T): T {
    if (!this.installed) throw new BridgeError('not_installed', 'OpenComputers is not installed on this server')
    if (!this.loaded) throw new BridgeError('not_found', 'the chunk at 4,64,9 is not loaded')
    return run()
  }

  /** Answers computer.wait as a body that has it does: once, when the file is there or the computer is not. */
  serveWait(): void {
    this.game.handlers['computer.wait'] = (p) =>
      this.guard(async () => {
        const started = Date.now()
        for (;;) {
          const waited = Date.now() - started
          if (!this.loaded) return { reason: 'unloaded', waited }
          if (!this.running) return { reason: 'stopped', waited, running: false, ...(this.error ? { error: this.error } : {}) }
          const text = this.files.get(String(p.path))
          const size = text === undefined ? undefined : Buffer.byteLength(text)
          if (size !== undefined && (p.size === undefined || p.size === size)) return { reason: 'found', waited, running: true, size }
          if (waited >= Number(p.timeoutMs ?? 0)) return { reason: 'timeout', waited, running: true }
          await new Promise((resolve) => setTimeout(resolve, 1))
        }
      })
  }

  private tmpUsed(): number {
    let used = 0
    for (const [name, text] of this.files) if (name.startsWith('/tmp/')) used += 512 + Buffer.byteLength(text)
    return used
  }

  /** Writes a file as the computer does: one in /tmp that no longer fits is not written, and the screen says so. */
  private write(path: string, text: string): void {
    const old = this.files.get(path)
    if (path.startsWith('/tmp/') && this.tmpUsed() - (old === undefined ? 0 : 512 + Buffer.byteLength(old)) + 512 + Buffer.byteLength(text) > this.tmpTotal) {
      this.shown.push('not enough space')
      return
    }
    this.files.set(path, text)
  }

  /** Ends the command that hangs, as if it had come back by itself. */
  finish(outcome: { out?: string; err?: string; status?: number } = {}): void {
    const hung = this.hung
    if (!hung) return
    this.hung = undefined
    this.write(hung.out, (this.files.get(hung.out) ?? '') + (outcome.out ?? ''))
    this.write(hung.err, (this.files.get(hung.err) ?? '') + (outcome.err ?? ''))
    this.write(hung.status, `${outcome.status ?? 0}\n`)
    this.write(hung.done, '1\n')
  }

  private atPrompt(): boolean {
    return this.running && !this.cat && !this.hung
  }

  private screen(): Json {
    const lines = [...this.shown]
    if (this.atPrompt()) lines.push(`${this.cwd} # ${this.pending}`.trimEnd())
    return { block: 'computer', computer: true, at: AT, running: this.running, ...(this.error ? { error: this.error } : {}), ...(this.running ? { uptime: 42 } : {}), hasScreen: true, on: true, keyboard: this.keyboard, width: 80, height: 25, lines }
  }

  private read(p: Json): Json {
    const path = String(p.path)
    if (!this.running && path.startsWith('/tmp')) throw new BridgeError('not_found', 'the computer has no temporary file system')
    if ([...this.files.keys()].some((name) => name.startsWith(`${path}/`))) throw new BridgeError('bad_request', `${path} is a directory; computer.list lists it`)
    const text = this.files.get(path)
    if (text === undefined) throw new BridgeError('not_found', `no such file on the computer: ${path}`)
    const bytes = Buffer.from(text, 'utf8')
    const offset = Number(p.offset ?? 0)
    const part = bytes.subarray(offset, offset + Number(p.limit ?? 32768))
    const eof = offset + part.length >= bytes.length
    return { path, fs: 'abc', size: bytes.length, offset, bytes: part.length, text: part.toString('utf8'), eof, ...(eof ? {} : { next: offset + part.length }) }
  }

  private list(p: Json): Json {
    const base = `${String(p.path).replace(/\/$/, '')}/`
    const names = new Map<string, Json>()
    for (const [name, text] of this.files) {
      if (!name.startsWith(base)) continue
      const rest = name.slice(base.length)
      const head = rest.split('/')[0]!
      names.set(head, rest.includes('/') ? { name: head, dir: true } : { name: head, size: Buffer.byteLength(text) })
    }
    return { path: p.path, fs: 'abc', entries: [...names.values()], total: names.size, offset: 0, more: 0 }
  }

  private input(p: Json): Json {
    if (!this.reach) throw new BridgeError('out_of_reach', "the computer's screen and keyboard are out of reach; go next to the keyboard at 4,64,10 first")
    if (!this.keyboard) throw new BridgeError('no_keyboard', 'no keyboard is attached to the screen; without one the screen takes no input')
    if (!this.running) throw new BridgeError('not_running', 'the computer is switched off; nothing was sent, since a computer that is not running takes no input')
    const text = String(p.text ?? '') + String(p.paste ?? '')
    for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) this.typed(line)
    for (const key of (p.keys as string[] | undefined) ?? []) this.key(key)
    return { sent: { ...(p.text ? { text: String(p.text).length } : {}), ...(p.paste ? { paste: String(p.paste).length } : {}), ...(p.keys ? { keys: p.keys } : {}) }, signals: 1, queue: 1024 }
  }

  private typed(line: string): void {
    if (this.hung) return
    if (this.cat) {
      this.cat.text += line
      return
    }
    this.pending += line
    if (!this.pending.endsWith('\n')) return
    const entered = this.pending.trim()
    this.pending = ''
    this.shown.push(`${this.cwd} # ${entered}`)
    if (entered !== '') this.enter(entered)
  }

  private key(key: string): void {
    if (key === 'enter') this.typed('\n')
    else if (key === 'ctrl+d' && this.cat) {
      const { path, append, text } = this.cat
      const written = this.garble ? this.garble(text) : text
      const before = append ? (this.files.get(path) ?? '') : ''
      if (this.slowCatMs > 0) {
        // A real computer reads a long paste a few lines a second, writing as it goes, and closes the file at the end.
        const lines = written.match(/[^\n]*\n/g) ?? [written]
        let n = 0
        const step = (): void => {
          n++
          this.write(path, before + lines.slice(0, n).join(''))
          if (n < lines.length) setTimeout(step, this.slowCatMs)
          else this.cat = undefined
        }
        step()
        return
      }
      this.write(path, before + written)
      this.cat = undefined
    } else if (key === 'ctrl+c' && this.hung) {
      this.hung = undefined
      this.shown.push('^C')
    }
  }

  private resolve(path: string): string {
    return path.startsWith('/') ? path : `${this.cwd}/${path}`
  }

  private enter(line: string): void {
    this.ran.push(line)
    const cat = /^cat (>>?) (\S+)$/.exec(line)
    if (cat) {
      this.cat = { path: this.resolve(cat[2]!.replace(/"/g, '')), append: cat[1] === '>>', text: '' }
      return
    }
    const source = /^source (\S+) > (\S+) 2> (\S+) < \/dev\/null; echo 1 > (\S+)$/.exec(line)
    if (source) {
      const script = (this.files.get(source[1]!) ?? '').split('\n').filter((l) => l !== '')
      let out = ''
      let err = ''
      let status = 0
      // The shell opens the files its output goes to before it runs anything.
      this.write(source[2]!, '')
      this.write(source[3]!, '')
      for (const step of script) {
        const record = /^echo \$\? > (\S+)$/.exec(step)
        if (record) {
          this.write(source[2]!, out)
          this.write(source[3]!, err)
          this.write(record[1]!, `${status}\n`)
          continue
        }
        const outcome = this.commands.get(step) ?? { err: 'file not found\n', status: 1 }
        if (outcome === 'hang') {
          this.write(source[2]!, out)
          this.write(source[3]!, err)
          this.hung = { out: source[2]!, err: source[3]!, status: script[script.length - 1]!.replace(/^echo \$\? > /, ''), done: source[4]! }
          return
        }
        out += outcome.out ?? ''
        err += outcome.err ?? ''
        status = outcome.status ?? 0
      }
      this.write(source[2]!, out)
      this.write(source[3]!, err)
      this.write(source[4]!, '1\n')
      return
    }
    const rm = /^rm (\S+)\.\*$/.exec(line)
    if (rm) {
      for (const name of [...this.files.keys()]) if (name.startsWith(`${rm[1]}.`)) this.files.delete(name)
      return
    }
    this.shown.push(`sh: ${line.split(' ')[0]}: file not found`)
  }

  private drop(p: Json): Json {
    if (!this.reach) throw new BridgeError('out_of_reach', "the computer's screen and keyboard are out of reach; go next to the keyboard at 4,64,10 first")
    const name = String(p.name)
    if (name.startsWith('/') || name.includes('..')) throw new BridgeError('bad_request', 'name must be relative: a dropped file lands under the directory the computer\'s shell is in')
    if (this.dropWrites && this.atPrompt()) this.files.set(`${this.cwd}/${name}`, String(p.content ?? ''))
    return { name, bytes: Buffer.byteLength(String(p.content ?? '')) }
  }
}

function setup(): { game: FakeGame; pc: FakeComputer; ctx: ToolContext; helper: ToolContext } {
  const game = new FakeGame()
  const pc = new FakeComputer(game)
  const ctx = { botName: 'Alu', bridge: new BridgeApi(game), hooks: {}, now: () => Date.now() } as unknown as ToolContext
  return { game, pc, ctx, helper: { ...ctx, helper: 'h1' } }
}

async function run(tool: { run(ctx: ToolContext, input: never): Promise<ToolResult | string> }, ctx: ToolContext, input: unknown): Promise<ToolResult> {
  const res = await tool.run(ctx, input as never)
  return typeof res === 'string' ? { content: res } : res
}

const saved = { ...computerSettings }
beforeEach(() => {
  Object.assign(computerSettings, { settleMs: 0, pollMs: 1, writeWaitMs: 20, promptWaitMs: 20, newId: () => 'k3f9' })
})
afterEach(() => {
  Object.assign(computerSettings, saved)
  backgroundRuns.clear()
})

describe('the pieces of the shell wrapper', () => {
  it('The script is the command line by line, then a line that writes the status the shell holds; the line typed at the prompt sources it with stdout and stderr sent to files and stdin closed, and whatever happens writes the file that says the shell is back', () => {
    const files = shellFiles('k3f9')
    assert.deepEqual(files, { script: '/tmp/alu-k3f9.sh', out: '/tmp/alu-k3f9.out', err: '/tmp/alu-k3f9.err', status: '/tmp/alu-k3f9.rc', done: '/tmp/alu-k3f9.end', all: '/tmp/alu-k3f9.*' })
    assert.equal(shellScript('ls /home', files), 'ls /home\necho $? > /tmp/alu-k3f9.rc\n')
    assert.equal(shellScript('cd /home\r\n\n  ls | grep lua\n', files), 'cd /home\n  ls | grep lua\necho $? > /tmp/alu-k3f9.rc\n')
    assert.equal(shellRunLine(files), 'source /tmp/alu-k3f9.sh > /tmp/alu-k3f9.out 2> /tmp/alu-k3f9.err < /dev/null; echo 1 > /tmp/alu-k3f9.end\n')
  })

  it('The status file is read as a number; a missing or empty one is no status, not zero', () => {
    assert.deepEqual([shellStatus('0\n'), shellStatus('127\n'), shellStatus(' 1 '), shellStatus(''), shellStatus(undefined), shellStatus('true\n')], [0, 127, 1, undefined, undefined, undefined])
  })

  it('A shell prompt is the last line on the screen when it is a path and " #", with or without a host name; a line with something typed after it, another program\'s prompt, a crash screen or a blank screen is not', () => {
    assert.deepEqual(shellPrompt(['OpenOS 1.8.9', '/home #']), { cwd: '/home' })
    assert.deepEqual(shellPrompt(['box:/usr/bin #', '', '']), { cwd: '/usr/bin' })
    assert.deepEqual(shellPrompt(['/ #']), { cwd: '/' })
    assert.equal(shellPrompt(['/home # ls']), undefined)
    assert.equal(shellPrompt(['/home #', 'lua>']), undefined)
    assert.equal(shellPrompt(['Unrecoverable Error', '', 'too long without yielding']), undefined)
    assert.equal(shellPrompt([]), undefined)
    assert.equal(shellPrompt(['# a comment']), undefined)
  })

  it('A path goes onto a command line bare or in double quotes, and not at all when it has a character the shell would act on; text is cut into pastes at line ends', () => {
    assert.deepEqual([shellWord('/home/a.lua'), shellWord('/home/my file.lua'), shellWord('/home/a$b'), shellWord('/home/a*.lua')], ['/home/a.lua', '"/home/my file.lua"', undefined, undefined])
    assert.deepEqual(pasteChunks('a\nb\nc\nd', 2), ['a\nb\n', 'c\nd'])
    assert.deepEqual(pasteChunks('aaaa\nbb\n', 100, 5), ['aaaa\n', 'bb\n'])
    assert.deepEqual(pasteChunks(''), [])
  })

  it('A dropped file is named by its path below the directory the shell is in; a path elsewhere cannot be dropped', () => {
    assert.deepEqual([dropName('/home', '/home/a.lua'), dropName('/', '/etc/rc.cfg'), dropName('/home', '/home/lib/a.lua')], ['a.lua', 'etc/rc.cfg', 'lib/a.lua'])
    assert.deepEqual([dropName('/home', '/tmp/a.lua'), dropName('/home', '/home'), dropName('/home', '/homework/a.lua'), dropName('/home', `/home/${'a'.repeat(129)}`)], [undefined, undefined, undefined, undefined])
  })

  it('Lines are numbered from 1 with the width of the last number; a range outside the file is said to be', () => {
    assert.deepEqual(numbered('a\nb\nc\n'), { text: '1\ta\n2\tb\n3\tc', lines: 3 })
    assert.deepEqual(numbered('a\nb\nc\n', [2, -1]), { text: '2\tb\n3\tc', lines: 3 })
    assert.deepEqual(numbered(`${'x\n'.repeat(12)}`, [9, 10]), { text: ' 9\tx\n10\tx', lines: 12 })
    assert.deepEqual(numbered('a\n', [3, 4]), { error: 'view_range [3, 4] is outside the file, which has 1 lines.' })
    assert.deepEqual(numbered(''), { text: '', lines: 0 })
  })
})

describe('computer_shell', () => {
  it('Runs a command: the script is typed into cat in /tmp and ended with Ctrl+D, sourced with its output sent to files, and stdout, stderr and the status come back as the shell left them; the temporary files are removed afterwards', async () => {
    const { game, pc, ctx } = setup()
    pc.commands.set('ls /home', { out: 'hello.lua\n' })
    const res = await run(computerShell, ctx, { at: AT, command: 'ls /home' })
    assert.equal(res.isError, undefined, res.content)
    assert.equal(res.content, ['Exit status the shell reported: 0.', 'stdout:', 'hello.lua', 'stderr: (nothing)'].join('\n'))
    assert.deepEqual(res.data, { finished: true, status: 0, stdout: 'hello.lua\n', stderr: '' })
    assert.deepEqual(game.callsOf('computer.input'), [
      { bot: 'Alu', ...AT, paste: 'cat > /tmp/alu-k3f9.sh\n' },
      { bot: 'Alu', ...AT, paste: 'ls /home\necho $? > /tmp/alu-k3f9.rc\n', keys: ['ctrl+d'] },
      { bot: 'Alu', ...AT, paste: 'source /tmp/alu-k3f9.sh > /tmp/alu-k3f9.out 2> /tmp/alu-k3f9.err < /dev/null; echo 1 > /tmp/alu-k3f9.end\n' },
      { bot: 'Alu', ...AT, paste: 'rm /tmp/alu-k3f9.*\n' },
    ])
    assert.deepEqual([...pc.files.keys()], ['/home/hello.lua'])
  })

  it('A command that fails gives its stderr and the status the shell reported, as a result and not as a tool error', async () => {
    const { pc, ctx } = setup()
    pc.commands.set('cat /nope', { err: 'cat: /nope: file not found\n', status: 1 })
    const res = await run(computerShell, ctx, { at: AT, command: 'cat /nope' })
    assert.equal(res.isError, undefined)
    assert.equal(res.content, ['Exit status the shell reported: 1.', 'stdout: (nothing)', 'stderr:', 'cat: /nope: file not found'].join('\n'))
  })

  it('Several lines run one after the other and the status is the last one\'s', async () => {
    const { pc, ctx } = setup()
    pc.commands.set('false', { status: 1 })
    pc.commands.set('echo done', { out: 'done\n' })
    const res = await run(computerShell, ctx, { at: AT, command: 'false\necho done' })
    assert.match(res.content, /^Exit status the shell reported: 0\.\nstdout:\ndone\n/)
  })

  it('Not at a shell prompt (something half typed, or a program on the screen): nothing is typed, and the result shows the screen and says why', async () => {
    const { game, pc, ctx } = setup()
    pc.pending = 'rm -r /ho'
    const res = await run(computerShell, ctx, { at: AT, command: 'ls' })
    assert.equal(res.isError, true)
    assert.equal(
      res.content,
      [
        'Nothing was typed: the last line on the screen is not an OpenOS shell prompt (a path, then " #"), so a program may be running or something is half typed. Use computer_screen to see to it (ctrl+c interrupts a program), then call this again.',
        'The computer at (4,64,9) is running (up 42 s). Screen 80x25, keyboard attached.',
        'Screen:',
        '/home # rm -r /ho',
      ].join('\n'),
    )
    assert.deepEqual(game.callsOf('computer.input'), [])
  })

  it('A computer that is switched off, or a screen without a keyboard: nothing is typed, and the result says which, with the last error and how it is switched on', async () => {
    const { game, pc, ctx } = setup()
    pc.running = false
    pc.error = 'gui.Error.NoEnergy'
    pc.shown = []
    const off = await run(computerShell, ctx, { at: AT, command: 'ls' })
    assert.equal(off.isError, true)
    assert.equal(
      off.content,
      [
        'Nothing was typed: the computer is switched off (to switch it on, sneak and right-click its case with an empty hand: use_item with sneak).',
        'The computer at (4,64,9) is switched off. Its last error: gui.Error.NoEnergy. Screen 80x25, keyboard attached.',
        'The screen is blank.',
      ].join('\n'),
    )
    pc.running = true
    pc.error = undefined
    pc.keyboard = false
    const bare = await run(computerShell, ctx, { at: AT, command: 'ls' })
    assert.match(bare.content, /^Nothing was typed: no keyboard is attached to its screen\.\nThe computer at \(4,64,9\) is running \(up 42 s\)\. Screen 80x25, no keyboard attached: it takes no input\./)
    assert.deepEqual(game.callsOf('computer.input'), [])
  })

  it('A command that does not come back within the timeout: says so, gives the output so far and the screen, leaves the program running and the temporary files where they are', async () => {
    const { game, pc, ctx } = setup()
    pc.commands.set('echo start', { out: 'start\n' })
    pc.commands.set('lua wait.lua', 'hang')
    const res = await run(computerShell, ctx, { at: AT, command: 'echo start\nlua wait.lua', timeout: 1 })
    assert.equal(res.isError, true)
    assert.equal(
      res.content,
      [
        'Still running after 1 s; it was left running. ctrl+c with computer_screen interrupts it (ctrl+alt+c kills it). Its output so far is below; the shell writes in blocks, so the latest may be missing. The temporary files /tmp/alu-k3f9.* stay until you rm them or the computer restarts.',
        'stdout:',
        'start',
        'stderr: (nothing)',
        'The computer at (4,64,9) is running (up 42 s). Screen 80x25, keyboard attached.',
        'Screen:',
        '/home # cat > /tmp/alu-k3f9.sh',
        '/home # source /tmp/alu-k3f9.sh > /tmp/alu-k3f9.out 2> /tmp/alu-k3f9.err < /dev/null; echo 1 > /tmp/alu-k3f9.end',
      ].join('\n'),
    )
    assert.deepEqual(res.data, { finished: false, stdout: 'start\n', stderr: '' })
    // No ctrl+c, no rm: the last thing typed is the line that started it
    assert.equal(game.callsOf('computer.input').length, 3)
    assert.equal(pc.files.has('/tmp/alu-k3f9.sh'), true)
  })

  it('The computer stops while the command runs (out of memory, too long without yielding): the result says so and shows the screen, without waiting out the timeout', async () => {
    const { pc, ctx } = setup()
    pc.commands.set('lua spin.lua', 'hang')
    const started = Date.now()
    const pending = run(computerShell, ctx, { at: AT, command: 'lua spin.lua', timeout: 60 })
    setTimeout(() => {
      pc.running = false
      pc.error = 'too long without yielding'
      pc.shown = ['Unrecoverable Error', '', 'too long without yielding']
    }, 30)
    const res = await pending
    assert.ok(Date.now() - started < 5000)
    assert.equal(res.isError, true)
    assert.equal(
      res.content,
      [
        'The computer stopped while the command ran; what it printed went with /tmp.',
        'The computer at (4,64,9) is switched off. Its last error: too long without yielding. Screen 80x25, keyboard attached.',
        'Screen:',
        'Unrecoverable Error',
        '',
        'too long without yielding',
      ].join('\n'),
    )
  })

  it('The script does not arrive as typed (the computer lost input): the command is not run, and the result says so', async () => {
    const { game, pc, ctx } = setup()
    pc.garble = (text) => text.slice(0, 5)
    const res = await run(computerShell, ctx, { at: AT, command: 'ls /home' })
    assert.equal(res.isError, true)
    assert.match(res.content, /^The command was not run: its script did not arrive in \/tmp\/alu-k3f9\.sh as typed \(is \/tmp full, or did the computer drop input\?\)\.\n/)
    assert.equal(game.callsOf('computer.input').some((p) => String(p.paste).startsWith('source ')), false)
  })

  it('Out of reach: nothing is sent, and the error says to walk there with go_to first', async () => {
    const { pc, ctx } = setup()
    pc.reach = false
    const res = await run(computerShell, ctx, { at: AT, command: 'ls' })
    assert.deepEqual([res.isError, res.content], [true, "Nothing was sent: the computer's screen and keyboard are out of reach; go next to the keyboard at 4,64,10 first. Walk there with go_to, then call this again."])
  })

  it('A server without OpenComputers, and a body from before computers: each of the three tools says which it is', async () => {
    const { pc, ctx } = setup()
    pc.installed = false
    for (const [tool, input] of [[computerShell, { at: AT, command: 'ls' }], [computerScreen, { at: AT }], [computerEdit, { at: AT, command: 'view', path: '/home/hello.lua' }]] as const) {
      const res = await run(tool, ctx, input)
      assert.deepEqual([res.isError, res.content], [true, 'No computer here can be used: OpenComputers is not installed on this server.'], tool.name)
    }
    const old: ToolContext = { ...ctx, bridge: new BridgeApi(new FakeGame()) }
    for (const [tool, input] of [[computerShell, { at: AT, command: 'ls' }], [computerScreen, { at: AT }], [computerEdit, { at: AT, command: 'view', path: '/home/hello.lua' }]] as const) {
      const res = await run(tool, old, input)
      assert.deepEqual([res.isError, res.content], [true, 'The body on the game server is older than computers: it cannot read or use OpenComputers computers.'], tool.name)
    }
  })
})

describe('waiting for the computer', () => {
  const END = '/tmp/alu-k3f9.end'
  const readsOf = (game: FakeGame, path: string): number => game.callsOf('computer.read').filter((p) => p.path === path).length

  it('A body that has computer.wait does the waiting: one request for the file that says the shell is back, and the brain does not look for it itself', async () => {
    const { game, pc, ctx } = setup()
    pc.serveWait()
    pc.commands.set('ls /home', { out: 'hello.lua\n' })
    const res = await run(computerShell, ctx, { at: AT, command: 'ls /home', timeout: 20 })
    assert.equal(res.content, ['Exit status the shell reported: 0.', 'stdout:', 'hello.lua', 'stderr: (nothing)'].join('\n'))
    assert.deepEqual(game.callsOf('computer.wait').filter((p) => p.path === END), [{ bot: 'Alu', ...AT, path: END, timeoutMs: 20_000 }])
    assert.equal(readsOf(game, END), 0)
    assert.deepEqual([...pc.files.keys()], ['/home/hello.lua'])
  })

  it('A body from before computer.wait answers unknown_method, and the brain looks at the disk itself as before', async () => {
    const { game, pc, ctx } = setup()
    pc.commands.set('ls /home', { out: 'hello.lua\n' })
    const res = await run(computerShell, ctx, { at: AT, command: 'ls /home' })
    assert.equal(res.content, ['Exit status the shell reported: 0.', 'stdout:', 'hello.lua', 'stderr: (nothing)'].join('\n'))
    assert.ok(game.callsOf('computer.wait').length > 0)
    assert.ok(readsOf(game, END) > 0)
  })

  it('A body with too many waits already answers too_large, and this wait is done by looking', async () => {
    const { game, pc, ctx } = setup()
    game.handlers['computer.wait'] = () => {
      throw new BridgeError('too_large', 'at most 16 requests may wait for an answer at once')
    }
    pc.commands.set('ls /home', { out: 'hello.lua\n' })
    const res = await run(computerShell, ctx, { at: AT, command: 'ls /home' })
    assert.match(res.content, /^Exit status the shell reported: 0\./)
  })

  it('A wait longer than the body takes in one request is asked again until the time is up', async () => {
    const { game, pc, ctx } = setup()
    pc.serveWait()
    computerSettings.waitSliceMs = 400
    pc.commands.set('lua wait.lua', 'hang')
    const res = await run(computerShell, ctx, { at: AT, command: 'lua wait.lua', timeout: 1 })
    assert.match(res.content, /^Still running after 1 s; it was left running\./)
    const waits = game.callsOf('computer.wait').filter((p) => p.path === END)
    assert.ok(waits.length >= 3, `${waits.length} waits`)
    assert.ok(waits.every((p) => Number(p.timeoutMs) <= 400))
  })

  it('The computer stops during the wait: the body answers at once with that, and the result says so with the screen', async () => {
    const { pc, ctx } = setup()
    pc.serveWait()
    pc.commands.set('lua spin.lua', 'hang')
    const started = Date.now()
    const pending = run(computerShell, ctx, { at: AT, command: 'lua spin.lua', timeout: 60 })
    setTimeout(() => {
      pc.running = false
      pc.error = 'too long without yielding'
      pc.shown = ['Unrecoverable Error']
    }, 30)
    const res = await pending
    assert.ok(Date.now() - started < 5000)
    assert.deepEqual([res.isError, res.content], [true, ['The computer stopped while the command ran; what it printed went with /tmp.', 'The computer at (4,64,9) is switched off. Its last error: too long without yielding. Screen 80x25, keyboard attached.', 'Screen:', 'Unrecoverable Error'].join('\n')])
  })

  it('A long file typed into cat is read slowly by the computer: while the file on the disk keeps growing the wait goes on, past the time a file may stand still', async () => {
    const { pc, ctx } = setup()
    pc.serveWait()
    pc.slowCatMs = 8
    const text = Array.from({ length: 12 }, (_, i) => `line ${i}\n`).join('')
    const res = await run(computerEdit, ctx, { at: AT, command: 'create', path: '/etc/long', file_text: text })
    assert.equal(res.content, `Wrote /etc/long (${text.length} bytes) by typing it into cat. Read back from the disk, it matches.`)
  })

  it('A file typed into cat is waited for the same way: until the disk holds as many bytes as were typed, then read back', async () => {
    const { game, pc, ctx } = setup()
    pc.serveWait()
    const res = await run(computerEdit, ctx, { at: AT, command: 'create', path: '/etc/motd', file_text: 'hello\n' })
    assert.equal(res.content, 'Wrote /etc/motd (6 bytes) by typing it into cat. Read back from the disk, it matches.')
    assert.deepEqual(game.callsOf('computer.wait'), [{ bot: 'Alu', ...AT, path: '/etc/motd', timeoutMs: 20, size: 6 }])
    assert.equal(game.callsOf('computer.read').filter((p) => p.path === '/etc/motd').length, 1)
  })
})

describe('a command left in the background', () => {
  function background(ctx: ToolContext): { ctx: ToolContext; waitingFor: string[]; outcomes: string[] } {
    const waitingFor: string[] = []
    const outcomes: string[] = []
    return {
      waitingFor,
      outcomes,
      ctx: {
        ...ctx,
        signal: AbortSignal.abort(),
        background: {
          start: (what) => {
            waitingFor.push(what)
            return (outcome) => outcomes.push(outcome)
          },
        },
      },
    }
  }
  const HEAD = 'The command you left running in the background on the computer at (4,64,9) (k3f9: lua farm.lua) has an outcome:'

  it('background returns at once with the command typed and nothing collected; when it ends, the outcome a waited call would have given is handed over, and the temporary files are removed', async () => {
    const { game, pc, ctx } = setup()
    pc.serveWait()
    pc.commands.set('lua farm.lua', 'hang')
    const bg = background(ctx)
    const res = await run(computerShell, bg.ctx, { at: AT, command: 'lua farm.lua', background: true })
    assert.equal(res.isError, undefined, res.content)
    assert.equal(
      res.content,
      "Typed, and left running in the background as k3f9. When it ends, its exit status, stdout and stderr come to you by themselves and wake you (after 30 min at the latest, with what there is by then), so there is nothing to wait or poll for. Until then this computer's shell takes nothing else from computer_shell or computer_edit. computer_screen shows its screen; ctrl+alt+c there ends the command.",
    )
    assert.deepEqual(res.data, { finished: false, background: true, id: 'k3f9' })
    assert.deepEqual(bg.waitingFor, ['the command k3f9 left running on the computer at (4,64,9)'])
    assert.equal(game.callsOf('computer.input').length, 3)
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.deepEqual(bg.outcomes, [])

    pc.finish({ out: 'harvested 12\n', status: 0 })
    await waitFor('the outcome was handed over', () => bg.outcomes.length > 0)
    assert.deepEqual(bg.outcomes, [[HEAD, 'Exit status the shell reported: 0.', 'stdout:', 'harvested 12', 'stderr: (nothing)'].join('\n')])
    assert.deepEqual([...pc.files.keys()], ['/home/hello.lua'])
    assert.equal(backgroundRuns.size, 0)
  })

  it('While it runs, a second command and a file write on the same computer are refused by name and nothing is typed; computer_screen still reads and types', async () => {
    const { game, pc, ctx } = setup()
    pc.commands.set('lua farm.lua', 'hang')
    const bg = background(ctx)
    await run(computerShell, bg.ctx, { at: AT, command: 'lua farm.lua\necho done', background: true })
    const typed = game.callsOf('computer.input').length
    const refusal = 'Nothing was typed: the command you left running in the background on this computer (k3f9: lua farm.lua) has not ended, and its shell takes nothing else until it has. Its outcome comes to you by itself. computer_screen shows its screen; ctrl+alt+c there ends it.'
    const second = await run(computerShell, ctx, { at: AT, command: 'ls' })
    assert.equal(second.isError, true)
    assert.equal(second.content.split('\n')[0], refusal)
    const write = await run(computerEdit, ctx, { at: AT, command: 'create', path: '/home/a.lua', file_text: 'x\n' })
    assert.equal(write.content.split('\n')[0], refusal)
    assert.equal(game.callsOf('computer.input').length, typed)
    assert.equal((await run(computerScreen, ctx, { at: AT })).isError, undefined)

    pc.finish()
    await waitFor('the outcome was handed over', () => bg.outcomes.length > 0)
    assert.match((await run(computerShell, ctx, { at: AT, command: 'ls' })).content, /^Exit status the shell reported/)
  })

  it('The bot has walked away by the end: the outcome is still read from the disk, and says plainly that the temporary files were left behind and why', async () => {
    const { pc, ctx } = setup()
    pc.serveWait()
    pc.commands.set('lua farm.lua', 'hang')
    const bg = background(ctx)
    await run(computerShell, bg.ctx, { at: AT, command: 'lua farm.lua', background: true })
    pc.reach = false
    pc.finish({ out: 'harvested 12\n', status: 3 })
    await waitFor('the outcome was handed over', () => bg.outcomes.length > 0)
    assert.deepEqual(bg.outcomes, [
      [HEAD, 'Exit status the shell reported: 3.', 'stdout:', 'harvested 12', 'stderr: (nothing)', 'The temporary files /tmp/alu-k3f9.* were left behind (you are no longer within reach of its keyboard); /tmp is small, so rm them when you are at its keyboard and the shell is free.'].join('\n'),
    ])
    assert.equal(pc.files.has('/tmp/alu-k3f9.out'), true)
    assert.equal(backgroundRuns.size, 0)
  })

  it('The computer stops, or its chunk is unloaded, before the command ends: that is the outcome', async () => {
    const stopped = setup()
    stopped.pc.serveWait()
    stopped.pc.commands.set('lua farm.lua', 'hang')
    const first = background(stopped.ctx)
    await run(computerShell, first.ctx, { at: AT, command: 'lua farm.lua', background: true })
    stopped.pc.running = false
    stopped.pc.shown = []
    await waitFor('the outcome was handed over', () => first.outcomes.length > 0)
    assert.equal(first.outcomes[0], [HEAD, 'The computer stopped while the command ran; what it printed went with /tmp.', 'The computer at (4,64,9) is switched off. Screen 80x25, keyboard attached.', 'The screen is blank.'].join('\n'))

    const unloaded = setup()
    unloaded.pc.serveWait()
    unloaded.pc.commands.set('lua farm.lua', 'hang')
    const second = background(unloaded.ctx)
    await run(computerShell, second.ctx, { at: AT, command: 'lua farm.lua', background: true })
    unloaded.pc.loaded = false
    await waitFor('the outcome was handed over', () => second.outcomes.length > 0)
    assert.equal(second.outcomes[0], [HEAD, 'The computer is no longer loaded (nobody is near it and nothing keeps its chunk loaded): the command stands still with it until someone is near again, and its files cannot be read meanwhile. The temporary files /tmp/alu-k3f9.* are still there.'].join('\n'))
  })

  it('It is watched for a limited time; after that the outcome says it still runs, with the output so far, and the shell is no longer held', async () => {
    const { pc, ctx } = setup()
    pc.serveWait()
    computerSettings.backgroundMaxMs = 1200
    pc.commands.set('echo start', { out: 'start\n' })
    pc.commands.set('lua farm.lua', 'hang')
    const bg = background(ctx)
    await run(computerShell, bg.ctx, { at: AT, command: 'echo start\nlua farm.lua', background: true })
    await waitFor('the outcome was handed over', () => bg.outcomes.length > 0, 5000)
    assert.match(bg.outcomes[0]!, /\(k3f9: echo start\) has an outcome:\nStill running after 1 s; it was left running\..*\nstdout:\nstart\n/)
    assert.equal(backgroundRuns.size, 0)
  })

  it('Only the work line can be woken: without it nothing is typed', async () => {
    const { game, ctx } = setup()
    const res = await run(computerShell, ctx, { at: AT, command: 'ls', background: true })
    assert.deepEqual([res.isError, res.content], [true, 'Nothing was typed: only the work line can be woken by a command left in the background. Run it without background.'])
    assert.deepEqual(game.callsOf('computer.input'), [])
  })

  it('Through the agent: the work line gets the id at once, counts as still at work, and is woken with the outcome when the command ends', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    const pc = new FakeComputer(h.game)
    pc.serveWait()
    pc.commands.set('lua farm.lua', 'hang')
    const res = await modelCalls(h, 'computer_shell', { at: AT, command: 'lua farm.lua', background: true })
    assert.equal(res.isError, false)
    assert.match(res.content, /^Typed, and left running in the background as k3f9\./)
    assert.equal(h.agent.work.awaiting(), true)
    const before = h.llm.requests.length
    h.llm.enqueue(reply('The farm run is done.'))
    pc.finish({ out: 'harvested 12\n' })
    await waitFor('the model was woken with the outcome', () => h.llm.requests.length > before)
    await h.agent.whenIdle()
    assert.match(h.llm.lastUserText(before), /The command you left running in the background on the computer at \(4,64,9\) \(k3f9: lua farm\.lua\) has an outcome:\nExit status the shell reported: 0\.\nstdout:\nharvested 12\nstderr: \(nothing\)/)
    assert.equal(h.agent.work.awaiting(), false)
  })
})

describe('/tmp running full', () => {
  it('Too little room in /tmp before the command: nothing is typed, and the result gives the numbers and how much of it is this tool\'s own leftovers', async () => {
    const { game, pc, ctx } = setup()
    pc.tmpTotal = 8192
    pc.files.set('/tmp/alu-aaaa.out', 'x'.repeat(3000))
    pc.files.set('/tmp/alu-aaaa.sh', 'ls\n')
    pc.files.set('/tmp/notes.txt', 'mine\n')
    const res = await run(computerShell, ctx, { at: AT, command: 'ls /home' })
    assert.equal(res.isError, true)
    assert.equal(
      res.content,
      'Nothing was typed: /tmp on the computer has 3648 of 8192 bytes free, and the command needs about 4644 there: its script and the files that catch its output and report its end (each file costs 512 bytes besides what is in it). Without that room it could not report back. /tmp holds 3 files; 2 of them are left from earlier commands of this tool (/tmp/alu-*, 4027 bytes with their cost). rm what is no longer needed, then call this again.',
    )
    assert.deepEqual(game.callsOf('computer.input'), [])
  })

  it('/tmp runs full while the command runs, so its end cannot be recorded: once the prompt is back the result says that, not "still running", gives what was caught, and removes the files', async () => {
    const { pc, ctx } = setup()
    pc.serveWait()
    pc.tmpTotal = 8192
    pc.commands.set('lua dump.lua', { out: 'x'.repeat(6200) })
    const res = await run(computerShell, ctx, { at: AT, command: 'lua dump.lua', timeout: 1 })
    assert.equal(res.isError, undefined, res.content.slice(0, 300))
    const lines = res.content.split('\n')
    assert.equal(lines[0], 'The command ended, but its end could not be recorded: /tmp is full (416 of 8192 bytes free). stdout and stderr below may be cut short for the same reason. No exit status was recorded either.')
    assert.deepEqual([lines[1], lines[2]!.length, lines[3], lines.length], ['stdout:', 6200, 'stderr: (nothing)', 4])
    assert.deepEqual(Object.keys(res.data as object), ['finished', 'stdout', 'stderr'])
    assert.deepEqual([...pc.files.keys()], ['/home/hello.lua'])
  })

  it('The status was written before /tmp ran full and only the end could not be: the result still gives the status', async () => {
    const { pc, ctx } = setup()
    pc.tmpTotal = 8192
    pc.commands.set('lua dump.lua', { out: 'x'.repeat(6000), status: 2 })
    const res = await run(computerShell, ctx, { at: AT, command: 'lua dump.lua', timeout: 1 })
    assert.equal(res.content.split('\n')[0], 'The command ended, but its end could not be recorded: /tmp is full (102 of 8192 bytes free). stdout and stderr below may be cut short for the same reason. Exit status the shell reported: 2.')
    assert.equal((res.data as { status?: number }).status, 2)
  })

  it('/tmp is full and the program has not come back: the result says the end cannot be recorded and that only the screen tells whether it runs', async () => {
    const { pc, ctx } = setup()
    pc.tmpTotal = 8192
    pc.commands.set('lua dump.lua', 'hang')
    const pending = run(computerShell, ctx, { at: AT, command: 'lua dump.lua', timeout: 1 })
    setTimeout(() => pc.files.set('/tmp/alu-k3f9.out', 'x'.repeat(6500)), 100)
    const res = await pending
    assert.equal(res.isError, true)
    assert.match(res.content, /^Not back at the prompt after 1 s, and \/tmp is full \(\d+ of 8192 bytes free\): what the command prints from here on is lost, and its end cannot be recorded while \/tmp has no room, so only the screen tells whether it still runs\./)
  })

  it('The command ends with /tmp all but full: the result adds that stdout or stderr may be cut short', async () => {
    const { pc, ctx } = setup()
    pc.tmpTotal = 12_288
    pc.commands.set('lua dump.lua', { out: 'x'.repeat(9300) })
    const res = await run(computerShell, ctx, { at: AT, command: 'lua dump.lua' })
    const lines = res.content.split('\n')
    assert.deepEqual([res.isError, lines[0], lines[3], lines[4]], [undefined, 'Exit status the shell reported: 0.', 'stderr: (nothing)', '/tmp ran full while the command ran (384 of 12288 bytes free): stdout or stderr above may be cut short.'])
  })
})

describe('computer_edit', () => {
  it('view gives the file with numbered lines, a range of them, a directory as a listing, and says when there is no such file; none of it types anything', async () => {
    const { game, ctx } = setup()
    const whole = await run(computerEdit, ctx, { at: AT, command: 'view', path: '/home/hello.lua' })
    assert.equal(whole.content, '/home/hello.lua: 25 bytes, 2 lines.\n1\tprint("hi")\n2\tprint("bye")')
    const part = await run(computerEdit, ctx, { at: AT, command: 'view', path: '/home/hello.lua', view_range: [2, 2] })
    assert.equal(part.content, '/home/hello.lua: 25 bytes, 2 lines.\n2\tprint("bye")')
    const dir = await run(computerEdit, ctx, { at: AT, command: 'view', path: '/home' })
    assert.equal(dir.content, '/home is a directory with 1 entries (files with their size in bytes):\nhello.lua  25')
    const none = await run(computerEdit, ctx, { at: AT, command: 'view', path: '/home/nope.lua' })
    assert.deepEqual([none.isError, none.content], [true, 'There is no file /home/nope.lua on the computer.'])
    assert.deepEqual([game.callsOf('computer.input'), game.callsOf('computer.drop')], [[], []])
  })

  it('A file longer than one read is put together from its parts', async () => {
    const { game, pc, ctx } = setup()
    const text = `${'x'.repeat(99)}\n`.repeat(1000)
    pc.files.set('/home/big.txt', text)
    const res = await run(computerEdit, ctx, { at: AT, command: 'view', path: '/home/big.txt', view_range: [1000, 1000] })
    assert.equal(res.content, `/home/big.txt: 100000 bytes, 1000 lines.\n1000\t${'x'.repeat(99)}`)
    assert.deepEqual(game.callsOf('computer.read').map((p) => p.offset), [0, 65536])
  })

  it('create below the directory the shell is in: the file is dropped onto the screen under its relative name, read back, and confirmed', async () => {
    const { game, pc, ctx } = setup()
    const res = await run(computerEdit, ctx, { at: AT, command: 'create', path: '/home/lib/a.lua', file_text: 'return 1' })
    assert.deepEqual([res.isError, res.content], [undefined, 'Wrote /home/lib/a.lua (8 bytes) by dropping the file onto the screen. Read back from the disk, it matches.'])
    assert.deepEqual(game.callsOf('computer.drop'), [{ bot: 'Alu', ...AT, name: 'lib/a.lua', content: 'return 1' }])
    assert.equal(pc.files.get('/home/lib/a.lua'), 'return 1')
    assert.deepEqual(game.callsOf('computer.input'), [])
  })

  it('create elsewhere: typed into cat and ended with Ctrl+D, read back and confirmed; a last line left open gets its line break, and the result says so', async () => {
    const { game, pc, ctx } = setup()
    const res = await run(computerEdit, ctx, { at: AT, command: 'create', path: '/etc/motd.txt', file_text: 'hello\nworld' })
    assert.deepEqual([res.isError, res.content], [undefined, 'Wrote /etc/motd.txt (12 bytes) by typing it into cat. Read back from the disk, it matches. A line break was added at the end: typing into cat cannot leave the last line open.'])
    assert.deepEqual(game.callsOf('computer.input'), [
      { bot: 'Alu', ...AT, paste: 'cat > /etc/motd.txt\n' },
      { bot: 'Alu', ...AT, paste: 'hello\nworld\n', keys: ['ctrl+d'] },
    ])
    assert.equal(pc.files.get('/etc/motd.txt'), 'hello\nworld\n')
    assert.deepEqual(game.callsOf('computer.drop'), [])
  })

  it('A file of more lines than the computer queues signals for is typed in parts, the later ones appended, each sent once the disk holds the ones before', async () => {
    const { game, pc, ctx } = setup()
    const text = Array.from({ length: 2000 }, (_, n) => `line ${n + 1}\n`).join('')
    const res = await run(computerEdit, ctx, { at: AT, command: 'create', path: '/etc/big.txt', file_text: text })
    assert.deepEqual([res.isError, res.content], [undefined, `Wrote /etc/big.txt (${text.length} bytes) by typing it into cat. Read back from the disk, it matches.`])
    assert.equal(pc.files.get('/etc/big.txt'), text)
    const sent = game.callsOf('computer.input')
    assert.deepEqual(sent.map((p) => (String(p.paste).startsWith('cat ') ? p.paste : `${String(p.paste).split('\n').length - 1} lines, ${String(p.keys)}`)), [
      'cat > /etc/big.txt\n',
      '900 lines, ctrl+d',
      'cat >> /etc/big.txt\n',
      '900 lines, ctrl+d',
      'cat >> /etc/big.txt\n',
      '200 lines, ctrl+d',
    ])
  })

  it('A drop that leaves nothing on the disk falls back to typing the file into cat', async () => {
    const { game, pc, ctx } = setup()
    pc.dropWrites = false
    const res = await run(computerEdit, ctx, { at: AT, command: 'create', path: '/home/a.lua', file_text: 'return 1\n' })
    assert.deepEqual([res.isError, res.content], [undefined, 'Wrote /home/a.lua (9 bytes) by typing it into cat. Read back from the disk, it matches.'])
    assert.equal(game.callsOf('computer.drop').length, 1)
    assert.equal(game.callsOf('computer.input').length, 2)
  })

  it('str_replace changes the one place old_str occurs and writes the whole file back', async () => {
    const { pc, ctx } = setup()
    const res = await run(computerEdit, ctx, { at: AT, command: 'str_replace', path: '/home/hello.lua', old_str: 'print("bye")', new_str: 'print("later")' })
    assert.deepEqual([res.isError, res.content], [undefined, 'Replaced the text at line 2 of /home/hello.lua. Wrote /home/hello.lua (27 bytes) by dropping the file onto the screen. Read back from the disk, it matches.'])
    assert.equal(pc.files.get('/home/hello.lua'), 'print("hi")\nprint("later")\n')
  })

  it('str_replace with no match, and with several: nothing is written, and the result says how many and on which lines', async () => {
    const { game, pc, ctx } = setup()
    const none = await run(computerEdit, ctx, { at: AT, command: 'str_replace', path: '/home/hello.lua', old_str: 'print("no")', new_str: 'x' })
    assert.deepEqual([none.isError, none.content], [true, 'Nothing was changed: old_str does not occur in /home/hello.lua. It must match the file exactly, spaces and line breaks included.'])
    const many = await run(computerEdit, ctx, { at: AT, command: 'str_replace', path: '/home/hello.lua', old_str: 'print(', new_str: 'io.write(' })
    assert.deepEqual([many.isError, many.content], [true, 'Nothing was changed: old_str occurs 2 times in /home/hello.lua (lines 1, 2). Give more of the text around the one you mean, so that it occurs once.'])
    const missing = await run(computerEdit, ctx, { at: AT, command: 'str_replace', path: '/home/nope.lua', old_str: 'a', new_str: 'b' })
    assert.deepEqual([missing.isError, missing.content], [true, 'There is no file /home/nope.lua on the computer.'])
    assert.equal(pc.files.get('/home/hello.lua'), 'print("hi")\nprint("bye")\n')
    assert.deepEqual([game.callsOf('computer.input'), game.callsOf('computer.drop')], [[], []])
  })

  it('insert puts the text after the given line (0 is the top); a line beyond the end changes nothing', async () => {
    const { pc, ctx } = setup()
    const top = await run(computerEdit, ctx, { at: AT, command: 'insert', path: '/home/hello.lua', insert_line: 0, new_str: '-- greets' })
    assert.equal(top.isError, undefined, top.content)
    assert.match(top.content, /^Inserted after line 0 of \/home\/hello\.lua\. Wrote /)
    await run(computerEdit, ctx, { at: AT, command: 'insert', path: '/home/hello.lua', insert_line: 3, new_str: 'print("end")\n' })
    assert.equal(pc.files.get('/home/hello.lua'), '-- greets\nprint("hi")\nprint("bye")\nprint("end")\n')
    const beyond = await run(computerEdit, ctx, { at: AT, command: 'insert', path: '/home/hello.lua', insert_line: 9, new_str: 'x' })
    assert.deepEqual([beyond.isError, beyond.content], [true, 'Nothing was changed: insert_line 9 is beyond the end of /home/hello.lua, which has 4 lines.'])
  })

  it('What is on the disk after writing differs from what was sent: the result says so plainly, with the sizes, the first line that differs and the screen', async () => {
    const { pc, ctx } = setup()
    pc.garble = (text) => text.replace('world', 'wor')
    const res = await run(computerEdit, ctx, { at: AT, command: 'create', path: '/etc/motd.txt', file_text: 'hello\nworld\n' })
    assert.equal(res.isError, true)
    assert.equal(
      res.content,
      [
        'The text was typed at the keyboard, but /etc/motd.txt on the disk is not what was sent: 10 bytes there, 12 sent, first difference at line 2.',
        'The computer at (4,64,9) is running (up 42 s). Screen 80x25, keyboard attached.',
        'Screen:',
        '/home # cat > /etc/motd.txt',
        '/home #',
      ].join('\n'),
    )
  })

  it('Writing while the shell is not at a prompt, or out of reach: nothing is written and the result says why; view still reads', async () => {
    const { game, pc, ctx } = setup()
    pc.pending = 'edit x'
    const busy = await run(computerEdit, ctx, { at: AT, command: 'create', path: '/home/a.lua', file_text: 'x\n' })
    assert.match(busy.content, /^Nothing was typed: the last line on the screen is not an OpenOS shell prompt/)
    pc.pending = ''
    pc.reach = false
    const far = await run(computerEdit, ctx, { at: AT, command: 'create', path: '/home/a.lua', file_text: 'x\n' })
    assert.deepEqual([far.isError, far.content], [true, "Nothing was sent: the computer's screen and keyboard are out of reach; go next to the keyboard at 4,64,10 first. Walk there with go_to, then call this again."])
    assert.equal(pc.files.has('/home/a.lua'), false)
    assert.equal((await run(computerEdit, ctx, { at: AT, command: 'view', path: '/home/hello.lua' })).isError, undefined)
    assert.deepEqual(game.callsOf('computer.input'), [])
  })
})

describe('computer_screen', () => {
  it('Without text or keys it reads: one line on the machine and its screen, then the rows', async () => {
    const { game, pc, ctx } = setup()
    pc.shown = ['OpenOS 1.8.9 (1024k RAM)']
    const res = await run(computerScreen, ctx, { at: AT })
    assert.equal(res.content, ['The computer at (4,64,9) is running (up 42 s). Screen 80x25, keyboard attached.', 'Screen:', 'OpenOS 1.8.9 (1024k RAM)', '/home #'].join('\n'))
    assert.deepEqual(game.callsOf('computer.input'), [])
  })

  it('With text and keys: they are handed to the keyboard first (text typed, then the keys), and the screen read after; the result says what was handed over and that only the screen shows whether it was taken', async () => {
    const { game, ctx } = setup()
    const res = await run(computerScreen, ctx, { at: AT, text: 'lua', keys: ['enter'] })
    assert.equal(
      res.content,
      [
        'Handed to the keyboard: 3 characters typed; keys enter. Whether the computer took it shows only on the screen.',
        'The computer at (4,64,9) is running (up 42 s). Screen 80x25, keyboard attached.',
        'Screen:',
        '/home # lua',
        'sh: lua: file not found',
        '/home #',
      ].join('\n'),
    )
    assert.deepEqual(game.callsOf('computer.input'), [{ bot: 'Alu', ...AT, text: 'lua', keys: ['enter'] }])
  })

  it('Text longer than a line is pasted and not typed key by key; ctrl+c alone interrupts a program that hangs', async () => {
    const { game, pc, ctx } = setup()
    const long = 'x'.repeat(200)
    await run(computerScreen, ctx, { at: AT, text: long })
    assert.deepEqual(game.callsOf('computer.input')[0], { bot: 'Alu', ...AT, paste: long })
    pc.pending = ''
    pc.commands.set('lua wait.lua', 'hang')
    await run(computerShell, ctx, { at: AT, command: 'lua wait.lua', timeout: 1 })
    const res = await run(computerScreen, ctx, { at: AT, keys: ['ctrl+c'] })
    assert.match(res.content, /^Handed to the keyboard: keys ctrl\+c\. .*\n(.*\n)*\^C\n\/home #$/)
  })

  it('A computer that is off takes no input: the body refuses, and the result says nothing was sent', async () => {
    const { pc, ctx } = setup()
    pc.running = false
    const res = await run(computerScreen, ctx, { at: AT, keys: ['enter'] })
    assert.deepEqual([res.isError, res.content], [true, 'Nothing was sent: the computer is switched off; nothing was sent, since a computer that is not running takes no input.'])
  })
})

describe('who gets the computer tools', () => {
  it('The work line has all three; the talk line none; a helper has the two that read, and they refuse to type for it; none is a lookup a program may call', async () => {
    const names = (tools: readonly { name: string }[]): string[] => tools.map((tool) => tool.name).filter((name) => name.startsWith('computer_'))
    assert.deepEqual(names(WORK_TOOLS), ['computer_shell', 'computer_edit', 'computer_screen'])
    assert.deepEqual(names(TALK_TOOLS), [])
    assert.deepEqual(names(HELPER_TOOLS), ['computer_edit', 'computer_screen'])
    assert.deepEqual(QUERY_TOOLS.filter((name) => name.startsWith('computer_')), [])

    const { game, helper } = setup()
    const refused = 'Not done: a helper only looks, and this would type at the computer. Leave it to the work line.'
    for (const [tool, input] of [
      [computerShell, { at: AT, command: 'ls' }],
      [computerScreen, { at: AT, keys: ['enter'] }],
      [computerEdit, { at: AT, command: 'create', path: '/home/a.lua', file_text: 'x' }],
    ] as const) {
      const res = await run(tool, helper, input)
      assert.deepEqual([res.isError, res.content], [true, refused], tool.name)
    }
    assert.equal((await run(computerScreen, helper, { at: AT })).isError, undefined)
    assert.equal((await run(computerEdit, helper, { at: AT, command: 'view', path: '/home/hello.lua' })).isError, undefined)
    assert.deepEqual([game.callsOf('computer.input'), game.callsOf('computer.drop')], [[], []])
  })

  it('Called by the work line\'s model, a command runs through the agent like any other tool', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    const pc = new FakeComputer(h.game)
    pc.commands.set('uptime', { out: '00:00:42 up\n' })
    const res = await modelCalls(h, 'computer_shell', { at: AT, command: 'uptime' })
    assert.deepEqual([res.isError, res.content], [false, 'Exit status the shell reported: 0.\nstdout:\n00:00:42 up\nstderr: (nothing)'])
    const bad = await modelCalls(h, 'computer_edit', { at: AT, command: 'rename', path: '/home/a.lua' })
    assert.equal(bad.isError, true)
    assert.match(bad.content, /^Invalid arguments for computer_edit: command/)
  })
})
