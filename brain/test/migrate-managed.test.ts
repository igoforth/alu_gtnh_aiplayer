// tools/migrate-managed: the script that copies an install with separately run brains into the layout of a server
// that runs its brains itself. Run here against a made-up tree: what a dry run leaves alone, what --apply writes,
// that nothing is overwritten, that the mod's settings keep their other keys, and that no secret is printed.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { pythonMissing } from './fixture-pack.ts'
import { tmpDir } from './helpers.ts'

type T = { onTestFinished(fn: () => void): void }

const SCRIPT = path.resolve(import.meta.dirname, '../../tools/migrate-managed')
const SECRETS = ['PANEL-SECRET-LEADER', 'PANEL-SECRET-BETA', 'sk-SECRET-LEADER', 'sk-SECRET-BETA', 'SESSION-SECRET']
const unusable = process.platform === 'win32' || pythonMissing() || spawnSync('bash', ['--version']).status !== 0

function write(file: string, content: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`)
}

/** An old install: a game server that has run the mod, a leader and two members with their own data directories. */
function setup(t: T) {
  const tmp = tmpDir()
  t.onTestFinished(tmp.cleanup)
  const at = (...parts: string[]) => path.join(tmp.dir, ...parts)
  fs.mkdirSync(at('server', 'mods'), { recursive: true })
  write(at('server', 'config', 'aiplayer', 'aiplayer.json'), {
    bridgePort: 25590,
    maxBots: 4,
    allowedCommands: ['home', 'help', 'team join'],
    keyOfALaterVersion: { kept: [1, 2] },
  })
  write(at('old', 'leader', 'config.json'), {
    panel: { host: '0.0.0.0', port: 28999, password: 'PANEL-SECRET-LEADER', sessionSecret: 'SESSION-SECRET' },
    bridge: { tokenFile: '/somewhere/bridge-token.txt' },
    bot: { name: 'Alu' },
    providers: [{ apiKey: 'sk-SECRET-LEADER' }],
  })
  write(at('old', 'leader', 'memory.json'), { home: 'here' })
  fs.chmodSync(at('old', 'leader', 'memory.json'), 0o644)
  write(at('old', 'beta', 'config.json'), { panel: { password: 'PANEL-SECRET-BETA' }, bot: { name: 'Beta' }, providers: [{ apiKey: 'sk-SECRET-BETA' }] })
  write(at('old', 'beta', 'squad-id'), 'beta-squad-id\n')
  write(at('old', 'gamma', 'config.json'), { bot: { name: 'Gamma' } })
  write(at('old', 'shared', 'feedback.jsonl'), '{"n":1}\n')
  write(at('old', 'shared', 'production-plans', 'plan.json'), {})
  write(at('old', 'packdata', 'data.sqlite'), 'not really a database')
  const args = ['--server', at('server'), '--leader', at('old', 'leader'), '--member', `beta=${at('old', 'beta')}`, '--member', `gamma=${at('old', 'gamma')}`, '--shared', at('old', 'shared'), '--packdata', at('old', 'packdata')]
  const run = (...more: string[]) => {
    const done = spawnSync('bash', [SCRIPT, ...args, ...more], { encoding: 'utf8' })
    return { status: done.status, out: `${done.stdout}${done.stderr}` }
  }
  return { at, args, run }
}

function noSecret(out: string): void {
  for (const secret of SECRETS) assert.ok(!out.includes(secret), `the output holds ${secret}`)
}

describe.skipIf(unusable)('tools/migrate-managed', () => {
  it('A run without --apply says what it would do and changes nothing', (t) => {
    const s = setup(t)
    const before = fs.readFileSync(s.at('server', 'config', 'aiplayer', 'aiplayer.json'), 'utf8')
    const done = s.run('--resume')
    assert.equal(done.status, 0, done.out)
    assert.match(done.out, /Dry run: nothing is changed/)
    assert.match(done.out, /would: copy the member beta \(Beta\)/)
    assert.match(done.out, /To go back:/)
    assert.ok(!fs.existsSync(s.at('server', 'aiplayer')))
    assert.equal(fs.readFileSync(s.at('server', 'config', 'aiplayer', 'aiplayer.json'), 'utf8'), before)
    assert.deepEqual(fs.readdirSync(s.at('server', 'config', 'aiplayer')), ['aiplayer.json'])
    noSecret(done.out)
  })

  it('--apply copies every directory, writes the identities and leaves the old directories as they were', (t) => {
    const s = setup(t)
    const done = s.run('--apply')
    assert.equal(done.status, 0, done.out)
    noSecret(done.out)
    const home = s.at('server', 'aiplayer')
    assert.deepEqual(fs.readdirSync(path.join(home, 'bots')).sort(), ['beta', 'gamma', 'leader'])
    // The copies are whole, the config with its keys included; the sources are still there
    assert.equal(fs.readFileSync(path.join(home, 'bots', 'leader', 'config.json'), 'utf8'), fs.readFileSync(s.at('old', 'leader', 'config.json'), 'utf8'))
    assert.equal(fs.readFileSync(path.join(home, 'bots', 'beta', 'squad-id'), 'utf8'), 'beta-squad-id\n')
    assert.ok(fs.existsSync(path.join(home, 'shared', 'production-plans', 'plan.json')))
    assert.ok(fs.existsSync(path.join(home, 'packdata', 'data.sqlite')))
    assert.ok(fs.existsSync(s.at('old', 'beta', 'squad-id')))
    // What the mod reads as a stored bot (Identities.load): the directory's name as id, and the bot's name
    const beta = JSON.parse(fs.readFileSync(path.join(home, 'bots', 'beta', 'identity.json'), 'utf8')) as Record<string, unknown>
    assert.equal(beta.id, 'beta')
    assert.equal(beta.name, 'Beta')
    assert.equal(typeof beta.createdAt, 'number')
    assert.deepEqual(Object.keys(beta).sort(), ['createdAt', 'id', 'name'])
    assert.ok(!fs.existsSync(path.join(home, 'bots', 'leader', 'identity.json')))
    // Without --resume nothing says which brains were running
    assert.ok(!fs.existsSync(path.join(home, 'squad-state.json')))
    // Nothing of it is readable by anyone else, also what was wider at the source
    for (const file of [home, path.join(home, 'bots', 'leader'), path.join(home, 'bots', 'leader', 'memory.json'), path.join(home, 'bots', 'beta', 'identity.json'), path.join(home, 'shared', 'feedback.jsonl')]) {
      assert.equal(fs.statSync(file).mode & 0o077, 0, file)
    }
  })

  it("The mod's settings get the three values, keep every other key and are saved beside themselves first", (t) => {
    const s = setup(t)
    const file = s.at('server', 'config', 'aiplayer', 'aiplayer.json')
    const before = fs.readFileSync(file, 'utf8')
    const done = s.run('--apply')
    assert.equal(done.status, 0, done.out)
    // The panel stays where the leader's own config had it
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
      bridgePort: 25590,
      maxBots: 7,
      allowedCommands: ['home', 'help', 'team join'],
      keyOfALaterVersion: { kept: [1, 2] },
      panelHost: '0.0.0.0',
      panelPort: 28999,
    })
    const backups = fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith('aiplayer.json.bak-managed-'))
    assert.equal(backups.length, 1)
    assert.equal(fs.readFileSync(path.join(path.dirname(file), backups[0]!), 'utf8'), before)
    assert.ok(done.out.includes(backups[0]!), 'the way back names the saved copy')
  })

  it('--panel-port and --panel-host go before what the old config says, and --resume notes who starts with the server', (t) => {
    const s = setup(t)
    const done = s.run('--apply', '--resume', '--panel-port', '28765', '--panel-host', '127.0.0.1')
    assert.equal(done.status, 0, done.out)
    const settings = JSON.parse(fs.readFileSync(s.at('server', 'config', 'aiplayer', 'aiplayer.json'), 'utf8')) as Record<string, unknown>
    assert.equal(settings.panelHost, '127.0.0.1')
    assert.equal(settings.panelPort, 28765)
    // The shape BrainSupervisor.readState reads
    assert.deepEqual(JSON.parse(fs.readFileSync(s.at('server', 'aiplayer', 'squad-state.json'), 'utf8')), { leader: true, subordinates: ['beta', 'gamma'] })
  })

  it('A second --apply is refused and changes nothing', (t) => {
    const s = setup(t)
    assert.equal(s.run('--apply').status, 0)
    const file = s.at('server', 'config', 'aiplayer', 'aiplayer.json')
    const after = fs.readFileSync(file, 'utf8')
    fs.writeFileSync(s.at('server', 'aiplayer', 'bots', 'leader', 'memory.json'), 'written since')
    const again = s.run('--apply')
    assert.equal(again.status, 1, again.out)
    assert.match(again.out, /bots\/leader exists already/)
    assert.match(again.out, /nothing was changed/)
    noSecret(again.out)
    assert.equal(fs.readFileSync(s.at('server', 'aiplayer', 'bots', 'leader', 'memory.json'), 'utf8'), 'written since')
    assert.equal(fs.readFileSync(file, 'utf8'), after)
    assert.equal(fs.readdirSync(path.dirname(file)).length, 2)
  })

  it('What cannot become a stored member is refused before anything is copied', (t) => {
    const s = setup(t)
    const run = (...args: string[]) => {
      const done = spawnSync('bash', [SCRIPT, '--server', s.at('server'), '--leader', s.at('old', 'leader'), ...args, '--apply'], { encoding: 'utf8' })
      return { status: done.status, out: `${done.stdout}${done.stderr}` }
    }
    for (const id of ['leader', 'Beta', '../x', '']) {
      const done = run('--member', `${id}=${s.at('old', 'beta')}`)
      assert.equal(done.status, 1, `${id}: ${done.out}`)
      assert.match(done.out, /cannot be a member's id/)
    }
    // Two members with one name, and a member with the leader's
    write(s.at('old', 'gamma', 'config.json'), { bot: { name: 'beta' } })
    assert.match(run('--member', `beta=${s.at('old', 'beta')}`, '--member', `gamma=${s.at('old', 'gamma')}`).out, /have the same name/)
    write(s.at('old', 'gamma', 'config.json'), { bot: { name: 'ALU' } })
    assert.match(run('--member', `gamma=${s.at('old', 'gamma')}`).out, /has the leader's name/)
    // A config that names no bot, or is no JSON at all, says nothing of what it holds
    write(s.at('old', 'gamma', 'config.json'), '{"providers":[{"apiKey":"sk-SECRET-BETA"}], broken')
    const broken = run('--member', `gamma=${s.at('old', 'gamma')}`)
    assert.equal(broken.status, 1)
    assert.match(broken.out, /names no bot/)
    noSecret(broken.out)
    assert.ok(!fs.existsSync(s.at('server', 'aiplayer')))
  })
})
