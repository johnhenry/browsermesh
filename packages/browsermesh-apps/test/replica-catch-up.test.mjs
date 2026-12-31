// Run with: node --import ./test/_setup-globals.mjs --test test/replica-catch-up.test.mjs
//
// How much is sent at a time to replicas that lack data (#568). The rest is in cloud-storage.test.mjs, with a whole store.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createReplicaCatchUp } from '../src/internal/replica-catch-up.mjs'

const turn = () => new Promise((resolve) => setTimeout(resolve, 1))

/** Every replica lacks one object of `chunks` chunks. A piece is confirmed when the test says so. */
function store({ chunks = 20 } = {}) {
  const cids = Array.from({ length: chunks }, (_, i) => `c${i}`)
  const gone = new Set()
  const open = []
  const s = {
    gone, open, complete: [], most: 0, mostOf: {}, sent: {},
    chunksOnWay: () => open.reduce((n, p) => n + p.cids.length, 0),
    done(piece, error) { open.splice(open.indexOf(piece), 1); if (error) piece.reject(error); else piece.resolve() },
  }
  s.catchUp = createReplicaCatchUp({
    isReplica: (pubKey) => !gone.has(pubKey),
    objects: async () => [{ key: 'k', timestamp: 1, cids }],
    holds: async () => true,
    listed: async () => ({ ok: true }),
    whichHas: async (_pubKey, asked) => new Set(asked.length === 1 ? asked : []),
    push: (pubKey, piece) => new Promise((resolve, reject) => {
      open.push({ pubKey, cids: piece, resolve, reject })
      s.sent[pubKey] = [...(s.sent[pubKey] ?? []), ...piece]
      s.most = Math.max(s.most, s.chunksOnWay())
      s.mostOf[pubKey] = Math.max(s.mostOf[pubKey] ?? 0, open.filter((p) => p.pubKey === pubKey).reduce((n, p) => n + p.cids.length, 0))
    }),
    onComplete: (pubKey) => s.complete.push(pubKey),
    log: () => {},
  })
  return s
}

describe('replica catch-up: how much is sent at a time (#568)', () => {
  it('4 chunks for each replica, 16 for all, and every replica gets all of it', async () => {
    const s = store()
    const names = Array.from({ length: 10 }, (_, i) => `r${i}`)
    for (const name of names) s.catchUp.start(name)
    for (let i = 0; s.complete.length < names.length && i < 1000; i += 1) {
      await turn()
      if (s.open.length > 0) s.done(s.open[0])
    }
    assert.deepEqual([...s.complete].sort(), names)
    assert.equal(s.most, 16)
    for (const name of names) {
      assert.equal(s.mostOf[name], 4)
      assert.deepEqual(s.sent[name], Array.from({ length: 20 }, (_, i) => `c${i}`))
    }
  })

  it('a replica that fails, or goes away while it waits, gives its place to the next', async () => {
    const s = store()
    for (const name of ['a', 'b', 'c', 'd', 'gone', 'e']) s.catchUp.start(name)
    await turn()
    assert.deepEqual(s.open.map((p) => p.pubKey), ['a', 'b', 'c', 'd'])
    s.gone.add('gone')
    s.done(s.open[0], new Error('no acknowledgement'))
    await turn()
    assert.deepEqual(s.open.map((p) => p.pubKey), ['b', 'c', 'd', 'e'])
    for (const piece of [...s.open]) s.done(piece, new Error('closed'))
    await turn()
    s.catchUp.close()
    assert.equal(s.open.length, 0)
    assert.equal(s.sent.gone, undefined)
  })

  it('nothing more is sent after close()', async () => {
    const s = store()
    for (const name of ['a', 'b', 'c', 'd', 'e']) s.catchUp.start(name)
    await turn()
    s.catchUp.close()
    for (const piece of [...s.open]) s.done(piece)
    await turn()
    assert.equal(s.open.length, 0)
  })
})
