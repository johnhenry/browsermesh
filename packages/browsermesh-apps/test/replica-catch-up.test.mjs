// Run with: node --import ./test/_setup-globals.mjs --test test/replica-catch-up.test.mjs
//
// How much is sent at a time to replicas that lack data (#568). The rest is in cloud-storage.test.mjs, with a whole store.
import { describe, it, mock } from 'node:test'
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

// A replica that never confirms what it gets does not hold up the others (#756).
describe('replica catch-up: replicas that confirm nothing', () => {
  const STALL_MS = 30_000 // as in chunk-replication.mjs
  const flush = async () => { for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve)) }

  /** Runs for `ms`. A replica in `silent` never confirms and is given up after `STALL_MS`; the others confirm after `takes` ms. */
  async function run(s, { silent, takes = 50, ms, until = () => false }) {
    let now = 0
    const since = new Map()
    for (; now < ms && !until(); now += 50) {
      await flush()
      for (const piece of [...s.open]) {
        if (!since.has(piece)) since.set(piece, now)
        const age = now - since.get(piece)
        if (silent.has(piece.pubKey)) { if (age >= STALL_MS) s.done(piece, new Error('no acknowledgement')) } else if (age >= takes) s.done(piece)
      }
      await flush()
      mock.timers.tick(50)
    }
    await flush()
    return now
  }

  async function withDead(count, { takes, chunks = 100 } = {}) {
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const s = store({ chunks })
      const silent = new Set(Array.from({ length: count }, (_, i) => `dead${i}`))
      for (const name of silent) s.catchUp.start(name)
      s.catchUp.start('works')
      const ms = await run(s, { silent, takes, ms: 20 * 60_000, until: () => s.complete.includes('works') })
      return { ms, s, silent }
    } finally { mock.timers.reset() }
  }

  it('8 of them: another one gets its 100 chunks almost as soon as without them', async () => {
    const alone = await withDead(0)
    const { ms, s } = await withDead(8)
    assert.ok(ms <= alone.ms + 5000, `${ms} ms, and ${alone.ms} ms alone`)
    assert.equal(s.sent.works.length, 100)
    assert.ok(s.most <= (4 + 1 + 8) * 4, `${s.most} chunks at once`)
    s.catchUp.close()
  })

  it('a slow one that does confirm is not held up by them either', async () => {
    const alone = await withDead(0, { takes: 4000, chunks: 40 })
    const { ms } = await withDead(8, { takes: 4000, chunks: 40 })
    assert.ok(ms <= alone.ms + 10_000, `${ms} ms, and ${alone.ms} ms alone`)
  })

  for (const how of ['connects again', 'only answers again']) {
    it(`one of them comes back (${how}): it gets everything, and at full speed from then on`, async () => {
      mock.timers.enable({ apis: ['setTimeout'] })
      try {
        const s = store({ chunks: 100 })
        const silent = new Set(Array.from({ length: 8 }, (_, i) => `dead${i}`))
        for (const name of silent) s.catchUp.start(name)
        await run(s, { silent, ms: 3 * 60_000 })
        assert.deepEqual(s.complete, [])
        silent.delete('dead3')
        if (how === 'connects again') s.catchUp.connected('dead3')
        const ms = await run(s, { silent, ms: 20 * 60_000, until: () => s.complete.includes('dead3') })
        assert.deepEqual(s.complete, ['dead3'])
        // Without a new connection it waits for its next try (up to 5 minutes) and its turn.
        assert.ok(ms <= (how === 'connects again' ? 60_000 : 8 * 60_000), `${ms} ms`)
        s.catchUp.close()
      } finally { mock.timers.reset() }
    })
  }
})
