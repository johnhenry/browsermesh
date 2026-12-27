import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'
import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'

const execFileAsync = promisify(execFile)
const binPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'meshctl.mjs')

describe('bin/meshctl.mjs (real subprocess)', () => {
  it('node bin/meshctl.mjs --help exits 0 and prints a JSON document', async () => {
    const { stdout, stderr } = await execFileAsync(process.execPath, [binPath, '--help'])
    const doc = JSON.parse(stdout)
    assert.equal(doc.ok, true)
    assert.equal(doc.result.name, 'meshctl')
    // The only expected stderr content is Node's own experimental-feature
    // warning banner (localStorage, in this Node version) -- never meshctl
    // output, which always stays on its own streams per command.
    assert.doesNotMatch(stderr, /"ok"\s*:/)
  })

  it('node bin/meshctl.mjs (no args) exits 0 with the usage document', async () => {
    const { stdout } = await execFileAsync(process.execPath, [binPath])
    const doc = JSON.parse(stdout)
    assert.equal(doc.ok, true)
    assert.ok(Array.isArray(doc.result.commands))
  })

  it('an unknown command exits 2', async () => {
    await assert.rejects(
      execFileAsync(process.execPath, [binPath, 'bogus']),
      (err) => {
        assert.equal(err.code, 2)
        // Node's own experimental-feature warning banner may also land on
        // stderr ahead of meshctl's own output; meshctl's JSON document is
        // always the line starting with '{'.
        const jsonLine = err.stderr.split('\n').find((line) => line.startsWith('{'))
        const doc = JSON.parse(jsonLine)
        assert.equal(doc.error.code, 'EUSAGE')
        return true
      },
    )
  })

  it('hosts says which server it could not reach, and ends (#548)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meshctl-bin-'))
    const sockets = new Set()
    const listen = (onSocket) => new Promise((resolve) => {
      const server = createServer((s) => { sockets.add(s); s.on('error', () => {}); onSocket(s) })
      server.listen(0, '127.0.0.1', () => resolve(server))
    })
    const silent = await listen(() => {})
    const gone = await listen(() => {})
    const goneAt = `127.0.0.1:${gone.address().port}`
    await new Promise((resolve) => gone.close(resolve))
    const silentAt = `127.0.0.1:${silent.address().port}`
    try {
      for (const [flag, at, exit, code, reason] of [
        ['--signaling', goneAt, 1, 'ECONNECT', /could not connect to the signalling server at HOST: /],
        ['--signaling', silentAt, 6, 'ETIMEDOUT', /the signalling server at HOST did not answer within \d+ ms/],
        ['--wsh-relay', goneAt, 1, 'WSH_UNREACHABLE', /through the relay HOST \(no connection to it\)/],
        ['--wsh-relay', silentAt, 1, 'WSH_UNREACHABLE', /did not answer within 500 ms through the relay HOST \(no connection to it\)/],
      ]) {
        const args = ['hosts', flag, `ws://${at}/?token=secret`, '--host', 'A'.repeat(43), '--identity', join(dir, 'id.json'), '--timeout', '500', '--quiet']
        const err = await execFileAsync(process.execPath, [binPath, ...args], { timeout: 20_000 }).then(() => null, (e) => e)
        assert.equal(err?.code, exit, `${flag} ${at}: ${err?.signal ?? err?.stderr}`)
        const { error } = JSON.parse(err.stderr.split('\n').find((line) => line.startsWith('{')))
        assert.equal(error.code, code)
        assert.match(error.message, new RegExp(reason.source.replace('HOST', at.replaceAll('.', '\\.'))))
        assert.doesNotMatch(error.message, /secret/)
      }
    } finally {
      for (const s of sockets) s.destroy()
      silent.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
