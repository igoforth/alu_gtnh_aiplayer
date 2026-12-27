// The Antigravity CLI as an add-on (src/llm/antigravity-addon.ts): fetched the way Google's installer fetches it,
// from a release server and a bucket that are a fetch function here. Nothing leaves the machine.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { AddonError } from '../src/llm/addon.ts'
import { ensureAntigravity, installedAntigravity } from '../src/llm/antigravity-addon.ts'
import { antigravityExecutable } from '../src/llm/antigravity.ts'
import { tarGz } from './fixture-addon.ts'
import { tmpDir } from './helpers.ts'

const ARCHIVE = 'https://bucket.example/antigravity-cli/9.9.9/linux-x64/cli_linux_x64.tar.gz'
const EXE = 'https://bucket.example/antigravity-cli/9.9.9/windows-x64/cli_windows_x64.exe'

/** Google's release server and bucket: a manifest for each platform, and the files the manifests name. */
function releases(files: Record<string, Buffer>, manifest: (platform: string) => unknown) {
  const asked: string[] = []
  const fetchFn: typeof fetch = (input) => {
    const url = String(input)
    asked.push(url)
    const named = /\/manifests\/(\w+)\.json$/.exec(url)
    if (named) return Promise.resolve(Response.json(manifest(named[1]!)))
    const body = files[url]
    return Promise.resolve(body ? new Response(new Uint8Array(body), { headers: { 'content-length': String(body.length) } }) : new Response('no such file', { status: 404 }))
  }
  return { fetch: fetchFn, asked }
}

const sha512 = (data: Buffer) => createHash('sha512').update(data).digest('hex')
const refusal = (installing: Promise<unknown>): Promise<string> =>
  installing.then(() => assert.fail('it was not refused'), (e: unknown) => {
    assert.ok(e instanceof AddonError, String(e))
    return e.message
  })

describe('the Antigravity CLI add-on', () => {
  it('installs the build the release server names for the platform, checked against the manifest\'s hash, and then finds it without asking again', async () => {
    const dir = path.join(tmpDir('aiplayer-agy-addon-').dir, 'addons')
    const archive = tarGz([{ name: 'antigravity', data: '#!/bin/sh\necho agy\n', mode: 0o755 }])
    const server = releases({ [ARCHIVE]: archive }, () => ({ version: '9.9.9', url: ARCHIVE, sha512: sha512(archive) }))
    const lines: string[] = []
    const opts = { dir, platform: 'linux-x64', fetch: server.fetch, log: (line: string) => void lines.push(line) }
    assert.equal(installedAntigravity(opts), undefined)

    const executable = await ensureAntigravity(opts)
    assert.equal(executable, path.join(dir, 'antigravity-cli-linux-x64', 'agy'))
    assert.equal(fs.readFileSync(executable, 'utf8'), '#!/bin/sh\necho agy\n')
    if (process.platform !== 'win32') assert.equal(fs.statSync(executable).mode & 0o111, 0o111)
    assert.deepEqual(server.asked.map((url) => url.replace(/^https:\/\/[^/]+/, '')), ['/manifests/linux_amd64.json', '/antigravity-cli/9.9.9/linux-x64/cli_linux_x64.tar.gz'])
    assert.match(lines[0]!, /^downloading the Antigravity CLI 9\.9\.9 for linux-x64 from bucket\.example/)
    assert.match(lines[1]!, /^the Antigravity CLI 9\.9\.9 for linux-x64 is ready in /)
    assert.deepEqual(fs.readdirSync(dir), ['antigravity-cli-linux-x64'], 'nothing is left of the work')

    // The CLI replaces itself with newer builds: the tree is still the installed one
    fs.writeFileSync(executable, 'a newer build')
    assert.equal(await ensureAntigravity(opts), executable)
    assert.equal(server.asked.length, 2)
  })

  it('takes the Windows build as the program itself', async () => {
    const dir = path.join(tmpDir('aiplayer-agy-addon-').dir, 'addons')
    const exe = Buffer.from('MZ agy')
    const server = releases({ [EXE]: exe }, () => ({ version: '9.9.9', url: EXE, sha512: sha512(exe) }))
    const executable = await ensureAntigravity({ dir, platform: 'win32-x64', fetch: server.fetch, log: () => {} })
    assert.equal(executable, path.join(dir, 'antigravity-cli-win32-x64', 'agy.exe'))
    assert.deepEqual(fs.readFileSync(executable), exe)
    assert.equal(server.asked[0]!.endsWith('/manifests/windows_amd64.json'), true)
  })

  it('uses nothing that is not what the manifest names, and says what to do when the machine cannot reach the release server', async () => {
    const dir = path.join(tmpDir('aiplayer-agy-addon-').dir, 'addons')
    const archive = tarGz([{ name: 'antigravity', data: 'agy' }])
    const quiet = { dir, platform: 'linux-x64', log: () => {} }
    const tampered = releases({ [ARCHIVE]: tarGz([{ name: 'antigravity', data: 'other' }]) }, () => ({ version: '9.9.9', url: ARCHIVE, sha512: sha512(archive) }))
    assert.match(await refusal(ensureAntigravity({ ...quiet, fetch: tampered.fetch })), /integrity mismatch for cli_linux_x64\.tar\.gz .* It was not used/)
    const other = tarGz([{ name: 'something-else', data: 'x' }])
    const wrong = releases({ [ARCHIVE]: other }, () => ({ version: '9.9.9', url: ARCHIVE, sha512: sha512(other) }))
    assert.match(await refusal(ensureAntigravity({ ...quiet, fetch: wrong.fetch })), /has no file named antigravity/)
    const plain = releases({}, () => ({ version: '9.9.9', url: 'http://bucket.example/cli_linux_x64.tar.gz', sha512: sha512(archive) }))
    assert.match(await refusal(ensureAntigravity({ ...quiet, fetch: plain.fetch })), /names a download this brain does not take/)
    const down: typeof fetch = () => Promise.reject(new Error('getaddrinfo ENOTFOUND'))
    assert.match(await refusal(ensureAntigravity({ ...quiet, fetch: down })), /cannot ask .* for the current Antigravity CLI: getaddrinfo ENOTFOUND\. Install the CLI yourself .* AIPLAYER_ANTIGRAVITY_PATH/)
    assert.match(await refusal(ensureAntigravity({ ...quiet, platform: 'sunos-x64' })), /has no build for this platform \(sunos-x64\)/)
    assert.equal(installedAntigravity(quiet), undefined)
    assert.deepEqual(fs.readdirSync(dir).filter((name) => !name.startsWith('.') || name.endsWith('.tmp')), [], 'no tree and no work left')
  })

  it('runs the executable the environment names before any other', async () => {
    assert.equal(await antigravityExecutable({ env: { AIPLAYER_ANTIGRAVITY_PATH: '/opt/agy' } }), '/opt/agy')
  })
})
