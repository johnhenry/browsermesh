/**
 * How the admins of a resource keep their grant logs the same
 * (`src/internal/admin-sync.mjs`): what it costs with many admins, and that it
 * ends with one that is removed, that takes nothing, or that runs an earlier
 * release. Real identities and services on simulated links, each with a delay
 * and a rate.
 *
 * Run:
 *   node --import ./test/_setup-globals.mjs --test test/grant-log-admins.test.mjs
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { createGrantLogService } from '../src/grant-log.mjs'
import { createGrantLogService as createOldGrantLogService } from 'browsermesh-apps-0.38.1'
import { attachService } from '../src/mesh-service.mjs'
import { MAX_LINK_MESSAGE_BYTES } from '../src/internal/link-limits.mjs'
import { PeerRegistry } from '../src/peer-registry.mjs'
import { IdentityWallet, MeshIdentityManager, MeshPeerManager, TrustGraph, MeshACL } from '@johnhenry/browsermesh-core'

const RESOURCE = 's3:photos'
const DELAY_MS = 5
const BYTES_PER_MS = 5_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await sleep(10)
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${what}`)
}

/** `drop(from, to, data)`: a message that is lost without an error. `'hang'`: sending it never ends. `'refuse'`: the receiver does not take it, and says so. */
function createLinks({ drop } = {}) {
  const nodes = new Map()
  const down = new Set()
  const busyUntil = new Map()
  const inbox = new Map()
  const pair = (a, b) => [a, b].sort().join()
  const links = {
    bytes: 0,
    /** One rate for all that a node receives, in bytes per ms: node -> rate. */
    download: new Map(),
    /** @type {Array<{from: string, to: string, data: object, size: number}>} */
    sent: [],
    node({ podId, wallet }) {
      const listeners = new Set()
      const registry = new PeerRegistry({ localPodId: podId, peerManager: new MeshPeerManager({}), trustGraph: new TrustGraph(), acl: new MeshACL({ owner: podId }) })
      const node = {
        podId,
        wallet,
        registry,
        on(event, cb) { if (event === 'peer:connect') registry.onPeerConnect(cb) },
        off() {},
        onIncomingData(cb) { listeners.add(cb); return () => listeners.delete(cb) },
        async sendTo(to, data) {
          const link = `${podId}>${to}`
          if (!nodes.has(to) || down.has(pair(podId, to))) throw new Error('no connection to the peer')
          const text = JSON.stringify(data)
          const size = text.length
          if (size > MAX_LINK_MESSAGE_BYTES) throw new Error(`message of ${size} bytes is over the limit`)
          links.bytes += size
          const copy = JSON.parse(text)
          links.sent.push({ from: podId, to, data: copy, size })
          const lost = drop?.(podId, to, copy)
          if (lost === 'refuse') setTimeout(() => { for (const cb of listeners) cb(to, { type: data.type, resource: RESOURCE, answer: { id: data.page.id, i: data.page.i, epoch: 'refuses', taken: false } }) }, 2 * DELAY_MS)
          if (lost === 'hang') return new Promise(() => {})
          if (lost) return
          const queue = links.download.has(to) ? to : link
          const at = Math.max(busyUntil.get(queue) ?? 0, performance.now()) + size / (links.download.get(to) ?? BYTES_PER_MS)
          busyUntil.set(queue, at)
          // In the order in which it was sent.
          if (!inbox.has(queue)) inbox.set(queue, [])
          inbox.get(queue).push([podId, copy])
          setTimeout(() => {
            const [from, message] = inbox.get(queue).shift()
            if (!down.has(pair(from, to))) for (const cb of nodes.get(to).listeners) cb(from, message)
          }, Math.max(0, at + DELAY_MS - performance.now()))
        },
      }
      nodes.set(podId, { node, listeners })
      return node
    },
    /** A message made by the test: it is not in `sent`, and `drop` does not see it. */
    fake(from, to, data) {
      setTimeout(() => { if (!down.has(pair(from, to))) for (const cb of nodes.get(to).listeners) cb(from, data) }, DELAY_MS)
    },
    disconnect(a, b) {
      down.add(pair(a, b))
      nodes.get(a).node.registry.disconnect(b)
      nodes.get(b).node.registry.disconnect(a)
    },
    connect(a, b) {
      down.delete(pair(a, b))
      for (const [x, y] of [[a, b], [b, a]]) {
        const { registry } = nodes.get(x).node
        registry.addPeer(y)
        registry.connect(y)
      }
    },
  }
  return links
}

/**
 * `count` admins; the first one made the log, with `records` grants more. All are connected, and have the log.
 * `atOnce`: they are made admins at the same moment, with this download rate. `old`: these run the release before `after` in the records.
 */
async function createAdmins(t, count, { records = 0, atOnce, old = [], ...opts } = {}) {
  const links = createLinks(opts)
  const admins = []
  for (let i = 0; i < count; i += 1) {
    const wallet = new IdentityWallet({ identityManager: new MeshIdentityManager({}) })
    const { podId } = await wallet.createIdentity(`admin-${i}`)
    const node = links.node({ podId, wallet })
    const admin = { podId, node, api: null, handle: null, notTold: [], silent: [] }
    admin.open = () => {
      admin.handle = attachService(node, null, (old.includes(i) ? createOldGrantLogService : createGrantLogService)({
        resource: RESOURCE,
        founder: admins[0]?.podId ?? podId,
        onReady: (api) => { admin.api = api },
        onLog: (kind, detail) => {
          if (kind !== 'grant-log-service:admin-not-told') return
          admin.notTold.push(detail.to)
          admin.silent.push(detail.neverAnswered)
        },
      }))
    }
    admin.open()
    t.after(() => admin.handle.teardown())
    admins.push(admin)
  }
  const [first, ...others] = admins
  for (const [i, a] of admins.entries()) for (const b of admins.slice(i + 1)) links.connect(a.podId, b.podId)
  await first.api.bootstrapAdmin()
  if (records > 0) await first.api.grant('someone', Array.from({ length: records }, (_, i) => `extra-${i}`))
  if (atOnce) for (const { podId } of others) links.download.set(podId, atOnce)
  if (atOnce) await Promise.all(others.map(async ({ podId }) => { await first.api.grant(podId, 'admin'); await first.api.syncWith(podId).catch(() => {}) }))
  else for (const { podId } of others) await first.api.grant(podId, 'admin')
  if (!atOnce) for (const { podId } of others) await first.api.syncWith(podId).catch(() => {}) // the admins tell each other too
  await waitFor(() => admins.every(({ api }) => api.effective().admins.length === count), 'all are admins', 60_000)
  await sleep(500)
  return { links, admins, logBytes: JSON.stringify(first.api.toJSON()).length }
}

const knows = (podId, scope) => ({ api }) => api.effective().grants[podId]?.includes(`${RESOURCE}:${scope}`) ?? false
const isNew = ({ have, want, gave }) => Boolean(have || want || gave)

describe('many admins', { concurrency: true }, () => {
  it('a grant, and all that connect again, cost much less than one log for each', { timeout: 120_000 }, async (t) => {
    const { links, admins, logBytes } = await createAdmins(t, 12, { records: 600 })

    links.bytes = 0
    await admins[3].api.grant('dave', 'read')
    await waitFor(() => admins.every(knows('dave', 'read')), 'all know of the grant')
    await sleep(500)
    assert.ok(links.bytes < logBytes, `${links.bytes} bytes for one grant, the log has ${logBytes}`)

    // One was away while something was granted.
    const back = admins[11]
    for (const { podId } of admins.slice(0, 11)) links.disconnect(podId, back.podId)
    await admins[4].api.grant('erin', 'read')
    await back.api.grant('frank', 'read')
    await waitFor(() => admins.slice(0, 11).every(knows('erin', 'read')), 'the others know of the grant')
    assert.equal(knows('erin', 'read')(back), false)
    links.bytes = 0
    for (const { podId } of admins.slice(0, 11)) links.connect(podId, back.podId)
    await waitFor(() => admins.every((admin) => knows('erin', 'read')(admin) && knows('frank', 'read')(admin)), 'all know of both')
    await sleep(500)
    assert.ok(links.bytes < logBytes, `${links.bytes} bytes when one came back, the log has ${logBytes}`)

    // Everybody connects again, and nothing is new.
    for (const [i, a] of admins.entries()) for (const b of admins.slice(i + 1)) links.disconnect(a.podId, b.podId)
    links.bytes = 0
    for (const [i, a] of admins.entries()) for (const b of admins.slice(i + 1)) links.connect(a.podId, b.podId)
    await sleep(1500)
    assert.ok(links.bytes < 2 * logBytes, `${links.bytes} bytes when all connected again, the log has ${logBytes}`)
  })

  it('made admins at the same moment, each gets the log about once', { timeout: 120_000 }, async (t) => {
    const { links, admins, logBytes } = await createAdmins(t, 10, { records: 1500, atOnce: 1000 })
    await sleep(9000) // one that is taken for an earlier release is sent the whole log within 2 s, and up to 3 s more
    assert.ok(links.bytes < 1.7 * (admins.length - 1) * logBytes, `${(links.bytes / logBytes).toFixed(1)} logs for ${admins.length - 1} admins`)
    assert.ok(admins.every(knows('someone', 'extra-1499')))
    assert.deepEqual(admins.flatMap(({ notTold }) => notTold), [])
  })

  it('one that does not know yet that the other is an admin hears of it from that one', { timeout: 60_000 }, async (t) => {
    const { links, admins: [alice, bob, carol] } = await createAdmins(t, 3)
    await alice.api.revoke(carol.podId, 'admin')
    await waitFor(() => [bob, carol].every(({ api }) => !api.effective().admins.includes(carol.podId)), 'carol is no admin')
    links.disconnect(alice.podId, bob.podId)
    links.disconnect(bob.podId, carol.podId)
    await alice.api.grant(carol.podId, 'admin')
    await alice.api.syncWith(carol.podId)
    await carol.api.grant('dave', 'read')
    links.connect(bob.podId, carol.podId)
    await waitFor(() => knows('dave', 'read')(bob) && bob.api.effective().admins.includes(carol.podId), 'bob has the grants of carol', 30_000)
  })

  it('one that is getting a log and does not know yet that the other is an admin is not sent the whole log', { timeout: 120_000 }, async (t) => {
    // What carol sends without being asked, as with a connection: bob would know from it that she is an admin.
    let isLost = () => false
    const { links, admins: [alice, bob, carol, dave], logBytes } = await createAdmins(t, 4, { records: 1500, drop: (from, to, data) => isLost(from, to) && Boolean(data.page) })
    isLost = (from, to) => from === carol.podId && to === bob.podId
    await alice.api.revoke(carol.podId, 'admin')
    await waitFor(() => [bob, carol, dave].every(({ api }) => !api.effective().admins.includes(carol.podId)), 'carol is no admin')
    for (const [a, b] of [[alice, bob], [alice, dave], [bob, carol], [bob, dave], [carol, dave]]) links.disconnect(a.podId, b.podId)
    await alice.api.grant(carol.podId, 'admin')
    carol.handle.teardown() // opened anew, she does not know which release bob has
    links.disconnect(alice.podId, carol.podId)
    carol.open()
    links.connect(alice.podId, carol.podId)
    await waitFor(() => knows('someone', 'extra-1499')(carol) && carol.api.effective().admins.includes(carol.podId), 'carol has the log', 30_000)
    await dave.api.grant('someone', Array.from({ length: 3000 }, (_, i) => `more-${i}`))
    links.download.set(bob.podId, 200) // about 5 s for what dave has
    links.sent.length = 0
    links.connect(bob.podId, dave.podId)
    links.connect(bob.podId, carol.podId)
    await waitFor(() => knows('someone', 'more-2999')(bob), 'bob has the grants of dave', 60_000)
    assert.ok(!bob.api.effective().admins.includes(carol.podId), 'bob did not know of carol until now')
    const fromCarol = () => links.sent.filter(({ from, to, data }) => from === carol.podId && to === bob.podId && data.page).reduce((sum, { size }) => sum + size, 0)
    assert.ok(fromCarol() < logBytes / 4, `${fromCarol()} bytes`)
    isLost = () => false
    links.connect(alice.podId, bob.podId)
    await waitFor(() => bob.api.effective().admins.includes(carol.podId) && knows('someone', 'more-2999')(carol), 'they have the same', 60_000)
    await sleep(6000)
    assert.ok(fromCarol() < logBytes / 4, `${fromCarol()} bytes`)
  })

  it('an admin that opened its store again gets the log once', { timeout: 60_000 }, async (t) => {
    const { links, admins, logBytes } = await createAdmins(t, 8, { records: 600 })
    const again = admins[7]
    await again.handle.teardown()
    links.bytes = 0
    again.open()
    for (const { podId } of admins.slice(0, 7)) { links.disconnect(podId, again.podId); links.connect(podId, again.podId) }
    await waitFor(() => knows('someone', 'extra-599')(again), 'it has the log')
    await sleep(1500)
    assert.ok(links.bytes < 4 * logBytes, `${links.bytes} bytes, the log has ${logBytes}`)
  })

  it('also when it takes long to check what it gets', { timeout: 120_000 }, async (t) => {
    const { links, admins, logBytes } = await createAdmins(t, 8, { records: 600 })
    const again = admins[7]
    await again.handle.teardown()
    const { wallet } = again.node
    const verify = wallet.verify.bind(wallet)
    wallet.verify = async (...args) => { await sleep(16); return verify(...args) } // some 6 s for the first page
    links.bytes = 0
    again.open()
    for (const { podId } of admins.slice(0, 7)) { links.disconnect(podId, again.podId); links.connect(podId, again.podId) }
    await waitFor(() => knows('someone', 'extra-599')(again), 'it has the log', 100_000)
    await sleep(1500)
    assert.ok(links.bytes < 2.5 * logBytes, `${links.bytes} bytes, the log has ${logBytes}`)
  })

  it('also when the connection breaks again and again before it has checked everything: it goes on from there (#692)', { timeout: 120_000 }, async (t) => {
    const { links, admins: [first, again] } = await createAdmins(t, 2, { records: 600 })
    await again.handle.teardown()
    const { wallet } = again.node
    const verify = wallet.verify.bind(wallet)
    let checks = 0
    wallet.verify = async (...args) => { checks += 1; await sleep(3); return verify(...args) }
    again.open()
    const reconnect = () => { links.disconnect(first.podId, again.podId); links.connect(first.podId, again.podId) }
    reconnect()
    // The first page has some 350 records.
    for (let i = 1; i <= 3; i++) {
      const before = checks
      await waitFor(() => checks > (i === 1 ? 100 : before) || knows('someone', 'extra-599')(again), 'it checks', 20_000)
      reconnect()
      await sleep(1500)
    }
    await waitFor(() => knows('someone', 'extra-599')(again), 'it has the log', 30_000)
    assert.ok(checks < 1000, `${checks} checks for some 600 records`)
    t.diagnostic(`${checks} checks`)
  })

  for (const [what, junk] of [['nothing', false], ['pages that are not valid', true]]) {
    it(`an admin that opened its store again gets the log from another one when the first sends ${what}`, { timeout: 60_000 }, async (t) => {
      let bad = null
      const { links, admins } = await createAdmins(t, 4, {
        records: 200,
        drop(from, to, data) {
          if (from !== bad?.from || to !== bad.to || !data.orSet || data.orSet.elements.length === 0) return false
          if (junk) links.fake(from, to, { ...data, orSet: { elements: data.orSet.elements.map(({ element }) => ({ element: element.replace('extra-', 'other-'), tags: [] })), tombstones: [] } })
          return true
        },
      })
      const again = admins[3]
      await again.handle.teardown()
      const { wallet } = again.node
      const verify = wallet.verify.bind(wallet)
      wallet.verify = async (...args) => { await sleep(10); return verify(...args) }
      bad = { from: admins[0].podId, to: again.podId }
      const start = performance.now()
      again.open()
      for (const { podId } of admins.slice(0, 3)) { links.disconnect(podId, again.podId); links.connect(podId, again.podId) }
      await waitFor(() => knows('someone', 'extra-199')(again), 'it has the log', 40_000)
      t.diagnostic(`after ${Math.round(performance.now() - start)} ms`)
    })
  }

  it('what is over the limit of one transfer comes in several', { timeout: 260_000 }, async (t) => {
    const { links, admins: [alice, bob] } = await createAdmins(t, 2)
    links.disconnect(alice.podId, bob.podId)
    // Both have much that the other one lacks, so that nearly every part of the two logs differs until the end.
    await alice.api.grant('someone', Array.from({ length: 12_000 }, (_, i) => `extra-${i}`))
    await alice.api.revoke('someone', 'extra-11999')
    await bob.api.grant('another', Array.from({ length: 6000 }, (_, i) => `extra-${i}`))
    links.sent.length = 0
    links.connect(alice.podId, bob.podId)
    const has = ({ api }) => api.effective().grants.someone?.length === 11_999 && api.effective().grants.another?.length === 6000
    await waitFor(() => has(alice) && has(bob), 'both have all of it', 200_000)
    const bytes = links.sent.reduce((sum, { data }) => sum + JSON.stringify(data).length, 0)
    assert.ok(bytes < 20e6, `${(bytes / 1e6).toFixed(1)} MB`)
  })
})

describe('an admin that is removed', { concurrency: true }, () => {
  for (const release of ['this release', 'an earlier release']) {
    it(`gets no grant that is made later, also while the log is being sent to it (${release})`, { timeout: 120_000 }, async (t) => {
      const isOld = release !== 'this release'
      let removed
      const { links, admins: [alice, bob, carol] } = await createAdmins(t, 3, {
        records: 2500,
        drop: (from, to, data) => isOld && (from === removed || to === removed) && isNew(data),
      })
      removed = carol.podId
      links.disconnect(alice.podId, carol.podId)
      links.disconnect(bob.podId, carol.podId)
      await alice.api.grant('someone', Array.from({ length: 2500 }, (_, i) => `more-${i}`))
      links.sent.length = 0
      links.connect(alice.podId, carol.podId)
      links.connect(bob.podId, carol.podId)
      const isPage = ({ to, data }) => to === carol.podId && data.orSet?.elements.length > 100
      await waitFor(() => links.sent.some(isPage), 'pages are being sent', 30_000)
      alice.api.syncWith(carol.podId).catch(() => {})
      await alice.api.grant('dave', 'read')
      await alice.api.revoke(carol.podId, 'admin')
      await alice.api.grant('erin', 'read')
      await waitFor(() => knows('erin', 'read')(bob), 'bob knows of it', 30_000)
      await sleep(3000)
      // By the record, not by the text: about one in 80 runs has a signature with "erin" in it.
      const told = links.sent.filter(({ data }) => data.orSet?.elements.some(({ element }) => JSON.parse(element).pubKey === 'erin')).map(({ to }) => to)
      assert.ok(told.includes(bob.podId))
      assert.ok(!told.includes(carol.podId))
      assert.equal(knows('erin', 'read')(carol), false)
    })
  }
})

describe('an admin that cannot be told', { concurrency: true }, () => {
  it('one that takes nothing is given up, with one warning, until something changes', { timeout: 180_000 }, async (t) => {
    let refuses = null
    const { links, admins: [alice, bob] } = await createAdmins(t, 2, {
      records: 600,
      drop: (from, to, data) => {
        if (refuses === null || (from !== refuses && to !== refuses)) return false
        return to === refuses && data.page ? 'refuse' : isNew(data)
      },
    })
    refuses = bob.podId
    const transfers = () => new Set(links.sent.filter(({ to, data }) => to === bob.podId && data.page).map(({ data }) => data.page.id)).size
    links.sent.length = 0
    await alice.api.grant('dave', 'read')
    await waitFor(() => alice.notTold.length > 0, 'it is given up', 150_000)
    assert.deepEqual([alice.notTold, alice.silent], [[bob.podId], [false]])
    const before = transfers()
    assert.ok(before <= 6, `${before} transfers`)
    await sleep(3000)
    assert.equal(transfers(), before)

    refuses = null
    await alice.api.grant('erin', 'read')
    await waitFor(() => knows('dave', 'read')(bob) && knows('erin', 'read')(bob), 'it is told again')
    assert.equal(alice.notTold.length, 1)
  })

  it('one that asks and then takes nothing gives up too', { timeout: 120_000 }, async (t) => {
    let refuses = null
    const { links, admins: [alice, bob] } = await createAdmins(t, 2, {
      records: 600,
      drop: (_from, to, data) => (to === refuses && data.page ? 'refuse' : false),
    })
    refuses = bob.podId
    links.sent.length = 0
    await alice.api.grant('dave', 'read')
    await waitFor(() => bob.notTold.length > 0, 'it gives up', 110_000)
    assert.deepEqual([bob.notTold, alice.notTold], [[alice.podId], []])
    assert.equal(links.sent.filter(({ data }) => data.want).length, 6)
  })
})

describe('a message that never goes out', { concurrency: true }, () => {
  for (const kind of ['have', 'page']) {
    const setUp = async (t) => {
      let hangs = false
      const made = await createAdmins(t, 2, { drop: (from, to, data) => (hangs && from === made.admins[0].podId && data[kind] && !data.have?.ack ? 'hang' : false) })
      return { ...made, setHangs: (value) => { hangs = value } }
    }

    it(`${kind}: the admin is told when it connects again`, { timeout: 60_000 }, async (t) => {
      const { links, admins: [alice, bob], setHangs } = await setUp(t)
      setHangs(true)
      alice.api.grant('carol', 'read').catch(() => {})
      alice.api.revoke('nobody', 'read').catch(() => {}) // a page, if nothing else sends one
      await sleep(4000)
      links.disconnect(alice.podId, bob.podId)
      setHangs(false)
      links.connect(alice.podId, bob.podId)
      await alice.api.grant('dave', 'read').catch(() => {})
      await waitFor(() => knows('carol', 'read')(bob) && knows('dave', 'read')(bob), 'bob knows of both', 15_000)
    })

    it(`${kind}: without a new connection it is told after the time limit`, { timeout: 90_000 }, async (t) => {
      const { admins: [alice, bob], setHangs } = await setUp(t)
      setHangs(true)
      alice.api.grant('carol', 'read').catch(() => {})
      await sleep(4000)
      setHangs(false)
      await waitFor(() => knows('carol', 'read')(bob), 'bob knows of it', 60_000)
    })
  }
})

describe('an admin whose page was loaded again has forgotten what it revoked, and no other admin is there', { concurrency: true }, () => {
  /** alice made it. bob could write, and alice, or carol as an admin, revoked that. Then carol left, and alice has an empty log. dave is no admin. */
  async function setUp(t, { by = 'alice', rounds = 1, missed = false } = {}) {
    const links = createLinks()
    const peers = {}
    const open = (name) => {
      const peer = peers[name]
      peer.handle = attachService(peer.node, null, createGrantLogService({ resource: RESOURCE, founder: peers.alice.podId, onReady: (api) => { peer.api = api } }))
      peer.handle.on('grant-log:grant-held-back', ({ pubKey, scopes }) => peer.heldBack.push([pubKey, ...scopes]))
    }
    for (const name of ['alice', 'bob', 'carol', 'dave', 'emma']) {
      const wallet = new IdentityWallet({ identityManager: new MeshIdentityManager({}) })
      const { podId } = await wallet.createIdentity(name)
      peers[name] = { podId, wallet, node: links.node({ podId, wallet }), heldBack: [] }
      open(name)
      t.after(() => peers[name].handle.teardown())
    }
    const { alice, bob, carol, dave, emma } = peers
    const all = [bob, carol, dave]
    for (const { podId } of all) links.connect(alice.podId, podId)
    links.connect(carol.podId, bob.podId)
    links.connect(carol.podId, dave.podId)
    const start = async () => { await alice.api.bootstrapAdmin(); await alice.api.grant(dave.podId, 'read') }
    await start()
    await alice.api.grant(carol.podId, 'admin')
    for (let i = 0; i < rounds; i += 1) {
      await alice.api.grant(bob.podId, 'write')
      for (const { podId } of all) await alice.api.syncWith(podId)
      await waitFor(() => all.every(knows(bob.podId, 'write')), 'bob can write')
      await peers[by].api.revoke(bob.podId, 'write')
      await waitFor(() => [alice, ...all].every((peer) => !knows(bob.podId, 'write')(peer)), 'bob cannot write')
    }
    await sleep(300)
    if (missed) { // carol revokes it too, and dave does not hear of that
      links.disconnect(carol.podId, dave.podId)
      links.disconnect(alice.podId, dave.podId)
      await carol.api.revoke(bob.podId, 'write')
      await sleep(500)
    }
    for (const { podId } of [alice, bob, dave]) links.disconnect(carol.podId, podId)
    for (const { podId } of [bob, dave]) links.disconnect(alice.podId, podId)
    await alice.handle.teardown()
    alice.node = links.node(alice) // the page is new
    open('alice')
    for (const { podId } of [bob, dave, emma]) links.connect(alice.podId, podId)
    links.sent.length = 0
    await start()
    const grant = async () => {
      await alice.api.grant(bob.podId, 'write')
      await Promise.all([bob, dave, emma].map(({ podId }) => alice.api.syncWith(podId)))
    }
    const canWrite = () => [alice, bob, dave, emma].map(knows(bob.podId, 'write'))
    return { links, ...peers, grant, canWrite }
  }

  for (const by of ['alice', 'carol']) {
    for (const rounds of [1, 3]) {
      it(`its grant is held back and it is told, the next one counts (revoked ${rounds} times, by ${by === 'alice' ? 'itself' : 'an admin that has left'})`, { timeout: 60_000 }, async (t) => {
        const { links, alice, bob, dave, emma, grant, canWrite } = await setUp(t, { by, rounds })
        await grant()
        await waitFor(() => alice.heldBack.length > 0, 'it is told')
        assert.deepEqual(alice.heldBack, [[bob.podId, `${RESOURCE}:write`]])
        assert.deepEqual(canWrite().slice(0, 3), [false, false, false])
        await grant()
        await waitFor(() => canWrite().every(Boolean), 'bob can write again')
        await sleep(1000)
        assert.deepEqual(canWrite(), [true, true, true, true])
        // Each sent it once what it lacked. emma had nothing.
        for (const { podId } of [bob, dave]) assert.equal(links.sent.filter(({ from, data }) => from === podId && data.orSet).length, 1)
        assert.equal(links.sent.filter(({ from, data }) => from === emma.podId && data.orSet).length, 0)
        await alice.api.revoke(bob.podId, 'write')
        await waitFor(() => canWrite().every((can) => !can), 'bob cannot write')
        await grant()
        await waitFor(() => canWrite().every(Boolean), 'and again')
        assert.equal(alice.heldBack.length, 1)
      })
    }
  }

  it('one peer holds a later revocation by an admin that has left, and another one only the earlier: the next grant counts for both', { timeout: 60_000 }, async (t) => {
    const { alice, grant, canWrite } = await setUp(t, { missed: true })
    await grant()
    await waitFor(() => alice.heldBack.length > 0, 'it is told')
    await sleep(500)
    await grant()
    await waitFor(() => canWrite().every(Boolean), 'bob can write again')
    await sleep(1000)
    assert.deepEqual(canWrite(), [true, true, true, true])
  })

  it('if it revokes instead, that counts for all, also for one that never knew', { timeout: 60_000 }, async (t) => {
    const { alice, bob, grant, canWrite } = await setUp(t, { by: 'carol' })
    await grant()
    await waitFor(() => alice.heldBack.length > 0, 'it is told')
    await alice.api.revoke(bob.podId, 'write')
    await waitFor(() => canWrite().every((can) => !can), 'bob cannot write')
  })

  it('only an admin is told, and the same grant does not bring it twice', { timeout: 60_000 }, async (t) => {
    const { links, alice, bob, dave, emma, grant } = await setUp(t)
    await grant()
    await waitFor(() => alice.heldBack.length > 0, 'it is told')
    await sleep(500)
    links.connect(bob.podId, dave.podId)
    links.connect(emma.podId, dave.podId)
    const pages = links.sent.filter(({ from, data }) => from === alice.podId && data.orSet).map(({ data }) => data)
    links.sent.length = 0
    for (const { podId } of [bob, emma]) for (const data of pages) links.fake(podId, dave.podId, data)
    for (let i = 0; i < 5; i += 1) for (const data of pages) links.fake(alice.podId, dave.podId, data)
    await sleep(1000)
    assert.equal(links.sent.filter(({ from, data }) => from === dave.podId && data.orSet).length, 0)
  })
})

describe('admins with an earlier release', () => {
  it('one hears of a grant, and gets the whole log at most once from each', { timeout: 120_000 }, async (t) => {
    let old = null
    const { links, admins, logBytes } = await createAdmins(t, 10, {
      records: 600,
      drop: (from, to, data) => (from === old || to === old) && isNew(data),
    })
    old = admins[9].podId
    for (const { podId } of admins.slice(0, 9)) links.disconnect(podId, old)
    await admins[2].api.grant('dave', 'read')
    await waitFor(() => admins.slice(0, 9).every(knows('dave', 'read')), 'the others know of it')
    links.sent.length = 0
    for (const { podId } of admins.slice(0, 9)) links.connect(podId, old)
    await waitFor(() => knows('dave', 'read')(admins[9]), 'it knows of the grant', 20_000)
    await sleep(8000)
    // What it sends itself is not counted: here it runs this release, and takes the others for earlier ones.
    const got = links.sent.reduce((sum, { to, size }) => sum + (to === old ? size : 0), 0)
    assert.ok(got < 10 * logBytes, `${got} bytes, the log has ${logBytes}`)

    links.bytes = 0
    await admins[5].api.grant('erin', 'read')
    await waitFor(() => knows('erin', 'read')(admins[9]), 'it knows of the second grant')
    await sleep(500)
    assert.ok(links.bytes < logBytes, `${links.bytes} bytes for one grant, the log has ${logBytes}`)
    assert.deepEqual(admins.flatMap(({ notTold }) => notTold), [])
  })
})

describe('ten admins, 10,000 records and a slow link', () => {
  // On a quiet machine it is once the log, and 7 s. On a busy one up to three are asked, but never all nine.
  const RECORDS = 10_000
  const has = (count) => ({ api }) => (api.effective().grants.someone ?? []).length >= count

  /** What is sent until the last admin has the log and a moment longer, and how long it takes. `disconnected`: those that stay away. */
  async function measure({ links, admins }, disconnected = []) {
    const last = admins.at(-1)
    links.download.set(last.podId, 1_000)
    links.sent.length = 0
    const start = performance.now()
    for (const admin of admins) if (admin !== last && !disconnected.includes(admin)) links.connect(admin.podId, last.podId)
    await waitFor(() => has(RECORDS)(last), 'it has the log', 90_000)
    const ms = performance.now() - start
    await sleep(5000)
    return { ms, bytes: links.sent.reduce((sum, { size }) => sum + size, 0) }
  }

  for (const [name, founderIsAway] of [['one that opened its store again', false], ['the same while the founder is away', true]]) {
    it(name, { timeout: 240_000 }, async (t) => {
      const { links, admins, logBytes } = await createAdmins(t, 10, { records: RECORDS })
      await waitFor(() => admins.every(has(RECORDS)), 'all have the log', 60_000)
      const last = admins.at(-1)
      for (const { podId } of admins.slice(0, -1)) links.disconnect(podId, last.podId)
      await last.handle.teardown()
      last.open()
      await sleep(500)
      const { ms, bytes } = await measure({ links, admins }, founderIsAway ? [admins[0]] : [])
      assert.ok(bytes < 3.5 * logBytes, `${bytes} bytes, the log has ${logBytes}`)
      assert.ok(ms < 80_000, `${ms.toFixed(0)} ms`)
    })
  }

  it('one that was away', { timeout: 400_000 }, async (t) => {
    const { links, admins } = await createAdmins(t, 10)
    const last = admins.at(-1)
    const others = admins.slice(0, -1)
    for (const { podId } of others) links.disconnect(podId, last.podId)
    await admins[0].api.grant('someone', Array.from({ length: RECORDS }, (_, i) => `extra-${i}`))
    await waitFor(() => others.every(has(RECORDS)), 'the others have the log', 250_000)
    const logBytes = JSON.stringify(admins[0].api.toJSON()).length
    const { ms, bytes } = await measure({ links, admins })
    assert.ok(bytes < 3.5 * logBytes, `${bytes} bytes, the log has ${logBytes}`)
    assert.ok(ms < 80_000, `${ms.toFixed(0)} ms`)
  })
})

describe('a connection that breaks', () => {
  it('what has arrived is kept, and not sent again', { timeout: 90_000 }, async (t) => {
    const RECORDS = 6_000
    const { links, admins: [alice, bob] } = await createAdmins(t, 2)
    links.disconnect(alice.podId, bob.podId)
    await alice.api.grant('someone', Array.from({ length: RECORDS }, (_, i) => `extra-${i}`))
    const logBytes = JSON.stringify(alice.api.toJSON()).length
    links.download.set(bob.podId, 1_000)
    links.sent.length = 0
    links.connect(alice.podId, bob.podId)
    const count = () => (bob.api.effective().grants.someone ?? []).length
    let breaks = 0
    for (let had = 0; had < RECORDS; had = count()) {
      await waitFor(() => count() > had, `more than ${had}`, 30_000)
      if (count() === RECORDS) break
      links.disconnect(alice.podId, bob.podId)
      breaks += 1
      await sleep(100)
      links.connect(alice.podId, bob.podId)
    }
    assert.ok(breaks >= 2, `${breaks}`)
    const bytes = links.sent.reduce((sum, { size }) => sum + size, 0)
    assert.ok(bytes < 1.6 * logBytes, `${bytes} bytes, the log has ${logBytes}`)
  })
})

describe('one peer does not hold up the others', { concurrency: true }, () => {
  const have = (digest, store) => ({ type: 'grant-log', resource: RESOURCE, have: { digest, store } })
  const page = (id, i, elements) => ({ type: 'grant-log', resource: RESOURCE, orSet: { elements: elements.map((element) => ({ element, tags: ['r'] })) }, page: { id, i, n: 4000 } })

  /** A node without rights that is connected to `to`. */
  async function connectNode(links, to) {
    const wallet = new IdentityWallet({ identityManager: new MeshIdentityManager({}) })
    const { podId } = await wallet.createIdentity('another')
    const node = links.node({ podId, wallet })
    links.connect(podId, to)
    return node
  }

  it('a log that has no admin any more: other nodes are answered as with one, and an admin it does not know can still send its log', { timeout: 90_000 }, async (t) => {
    const { links, admins: [alice, bob, carol] } = await createAdmins(t, 3, { records: 50 })
    await alice.api.revoke(bob.podId, 'admin')
    await alice.api.revoke(carol.podId, 'admin')
    await waitFor(() => [bob, carol].every(({ api }) => api.effective().admins.length === 1), 'only alice is one')
    links.disconnect(carol.podId, bob.podId)
    links.disconnect(carol.podId, alice.podId)
    await alice.api.grant(bob.podId, 'admin') // carol does not hear of these two
    await alice.api.grant(carol.podId, 'admin').catch(() => {})
    await waitFor(() => bob.api.effective().admins.includes(carol.podId), 'bob knows of both')
    await alice.api.revoke(alice.podId, 'admin').catch(() => {})
    links.connect(alice.podId, carol.podId)
    await waitFor(() => carol.api.effective().admins.length === 0, 'carol knows of no admin')
    assert.ok(knows('someone', 'extra-49')(carol))

    links.sent.length = 0
    const node = await connectNode(links, carol.podId)
    for (let i = 0; i < 6; i += 1) {
      await node.sendTo(carol.podId, have('99999-x', `store-${i % 2}`))
      await sleep(1000)
    }
    const got = links.sent.filter(({ to, data }) => to === node.podId && isNew(data))
    assert.ok(got.every(({ data }) => data.have?.ack), JSON.stringify(got).slice(0, 300))

    links.connect(bob.podId, carol.podId)
    await waitFor(() => carol.api.effective().admins.includes(bob.podId), 'carol has the log of bob', 30_000)
  })

  /** A store that is new on its node; the founder is away, and it does not know the two other admins. */
  async function newStore(t) {
    let cut = () => false
    const { links, admins } = await createAdmins(t, 3, { records: 3000, drop: (from, to, data) => cut(from, to, data) })
    const [alice, bob, carol] = admins
    const wallet = new IdentityWallet({ identityManager: new MeshIdentityManager({}) })
    const { podId } = await wallet.createIdentity('dave')
    const node = links.node({ podId, wallet })
    for (const admin of admins) links.disconnect(admin.podId, podId)
    await alice.api.grant(podId, 'admin').catch(() => {})
    await waitFor(() => [bob, carol].every(({ api }) => api.effective().admins.includes(podId)), 'the others know of dave')
    links.disconnect(alice.podId, bob.podId)
    links.disconnect(alice.podId, carol.podId)
    const dave = { podId, node, api: null }
    const handle = attachService(node, null, createGrantLogService({ resource: RESOURCE, founder: alice.podId, onReady: (api) => { dave.api = api } }))
    t.after(() => handle.teardown())
    return { links, alice, bob, carol, dave, setCut: (fn) => { cut = fn } }
  }

  it('a store that is opened again asks the founder and the admins for the log', { timeout: 60_000 }, async (t) => {
    const { links, admins: [alice, bob, carol, dave] } = await createAdmins(t, 4)
    for (const { api } of [carol, dave]) await api.syncWith(bob.podId)
    await alice.api.revoke(carol.podId, 'admin')
    await waitFor(() => bob.api.effective().admins.length === 3, 'bob knows of it')
    await sleep(500)
    await bob.handle.teardown()
    links.sent.length = 0
    bob.open()
    await sleep(500)
    const asked = links.sent.filter(({ from, data }) => from === bob.podId && data.ask).map(({ to }) => to)
    assert.deepEqual(asked.sort(), [alice.podId, dave.podId].sort())
  })

  it('a new store gets the log from another admin when the first one goes away in between', { timeout: 90_000 }, async (t) => {
    const { links, bob, carol, dave, setCut } = await newStore(t)
    let pages = 0
    setCut((from, to, data) => {
      if (from === bob.podId && to === dave.podId && data.page && (pages += 1) === 2) links.disconnect(bob.podId, dave.podId)
      return false
    })
    links.connect(bob.podId, dave.podId)
    links.connect(carol.podId, dave.podId)
    await waitFor(() => knows('someone', 'extra-2999')(dave) && dave.api.effective().admins.length === 4, 'dave has the log', 30_000)
    assert.ok(pages >= 2, `${pages} pages`)
  })

  it('a new store that has one record of the log gets the rest', { timeout: 90_000 }, async (t) => {
    const { links, alice, bob, carol, dave } = await newStore(t)
    const node = await connectNode(links, dave.podId)
    const first = alice.api.toJSON().elements.filter(({ element }) => { const { pubKey, scope, signedBy } = JSON.parse(element); return pubKey === signedBy && scope === `${RESOURCE}:admin` })
    assert.equal(first.length, 1)
    await node.sendTo(dave.podId, { type: 'grant-log', resource: RESOURCE, orSet: { elements: first, tombstones: [] }, page: { id: 'first', i: 0, n: 1 } })
    await sleep(500)
    assert.equal(dave.api.effective().admins.length, 0, 'it says nothing yet')
    links.connect(bob.podId, dave.podId)
    links.connect(carol.podId, dave.podId)
    await waitFor(() => knows('someone', 'extra-2999')(dave) && dave.api.effective().admins.length === 4, 'dave has the log', 30_000)
  })

  /** It opens its store again, and the others connect a moment later, when `node` has sent what it sends. */
  async function reopen(links, again, others, meanwhile) {
    await again.handle.teardown()
    for (const { podId } of others) links.disconnect(podId, again.podId)
    again.open()
    await meanwhile()
    await sleep(100)
    const start = performance.now()
    for (const { podId } of others) links.connect(podId, again.podId)
    await waitFor(() => knows('someone', 'extra-99')(again), 'it has the log', 30_000)
    return performance.now() - start
  }

  it('a store that was opened again fetches from the admins it knows, whoever else offers a log', { timeout: 60_000 }, async (t) => {
    const { links, admins: [alice, bob] } = await createAdmins(t, 2, { records: 100 })
    const alone = await reopen(links, bob, [alice], async () => {})
    const node = await connectNode(links, bob.podId)
    let n = 0
    const timer = setInterval(() => {
      for (let i = 0; i < 10; i += 1) node.sendTo(bob.podId, have(`${n += 1}-x`, `store-${i}`))
      node.sendTo(bob.podId, page('p', n % 4000, [`x-${n}`]))
    }, 50)
    t.after(() => clearInterval(timer))
    links.sent.length = 0
    const ms = await reopen(links, bob, [alice], async () => {})
    assert.ok(ms < alone + 1500, `${ms.toFixed(0)} ms, and ${alone.toFixed(0)} without the others`)
    await sleep(1000)
    const answers = () => links.sent.filter(({ to, data }) => to === node.podId && isNew(data))
    // While bob gets the log, the node may turn out to be an admin: it hears that it is heard, at most once a second.
    assert.ok(answers().length <= 1 + (ms + 1000) / 1000 && answers().every(({ data }) => data.have?.ack), JSON.stringify(answers()))
    await sleep(3000)
    const count = answers().length
    await sleep(3000)
    assert.equal(answers().length, count, 'and nothing once the log is there')
  })

  for (const [name, answers] of [['never answers', false], ['sends empty pages', true]]) {
    it(`an admin that offers many stores and ${name}`, { timeout: 90_000 }, async (t) => {
      let silent = null
      const { links, admins: [alice, bob, carol] } = await createAdmins(t, 3, { records: 100, drop: (from) => from === silent })
      const alone = await reopen(links, bob, [alice], async () => {})
      silent = carol.podId
      const send = (data) => links.fake(carol.podId, bob.podId, data)
      let n = 0
      const timer = setInterval(() => {
        n += 1
        send(have(`${n}-x`, `store-${n % 1000}`))
        if (answers) send(page('p', n % 4000, []))
      }, 20)
      t.after(() => clearInterval(timer))
      for (let i = 0; i < 1000; i += 1) send(have('1-x', `store-${i}`))
      await sleep(200)
      for (const who of ['dave', 'erin']) {
        const start = performance.now()
        await alice.api.grant(who, 'read')
        await waitFor(() => knows(who, 'read')(bob), 'bob knows of it', 20_000)
        const ms = performance.now() - start
        assert.ok(ms < 3000, `${ms.toFixed(0)} ms`)
      }

      // Also while its log is empty, as carol was one of its admins.
      const ms = await reopen(links, bob, [alice], async () => { send(have('1-x', 'store-1')) })
      assert.ok(ms < alone + 1500, `${ms.toFixed(0)} ms, and ${alone.toFixed(0)} without them`)
    })
  }

  it('answers from which nothing new comes are asked for less and less', { timeout: 60_000 }, async (t) => {
    let silent = null
    const { links, admins: [, bob, carol] } = await createAdmins(t, 3, { records: 100, drop: (from) => from === silent })
    silent = carol.podId
    let n = 0
    const wants = () => links.sent.filter(({ to, data }) => to === carol.podId && data.want)
    const seen = new Set()
    links.sent.length = 0
    const timer = setInterval(() => {
      links.fake(carol.podId, bob.podId, have(`${n += 1}-x`, 'store'))
      for (const { data: { want } } of wants()) {
        if (seen.has(want.id)) continue
        seen.add(want.id)
        links.fake(carol.podId, bob.podId, { type: 'grant-log', resource: RESOURCE, gave: { id: want.id, ok: true } })
      }
    }, 10)
    t.after(() => clearInterval(timer))
    await sleep(8000)
    assert.ok(wants().length >= 3 && wants().length <= 8, `${wants().length}`)
  })

  it('an admin that asks for everything again and again gets it a few times', { timeout: 90_000 }, async (t) => {
    const { links, admins: [alice, bob], logBytes } = await createAdmins(t, 2, { records: 1500 })
    await alice.api.grant('carol', 'read')
    await waitFor(() => knows('carol', 'read')(bob), 'bob knows of it')
    const { store } = links.sent.find(({ from, data }) => from === alice.podId && data.have?.store).data.have
    links.sent.length = 0
    let n = 0
    const timer = setInterval(() => {
      const table = (n += 1).toString(16).padStart(16, '0') + '0'.repeat(240)
      links.fake(bob.podId, alice.podId, { type: 'grant-log', resource: RESOURCE, want: { id: `w-${n}`, store, have: table } })
    }, 20)
    t.after(() => clearInterval(timer))
    await sleep(10_000)
    clearInterval(timer)
    const bytes = links.sent.filter(({ to, data }) => to === bob.podId && data.page).reduce((sum, { size }) => sum + size, 0)
    assert.ok(bytes > logBytes / 2 && bytes < 6 * logBytes, `${bytes} bytes, the log has ${logBytes}`)

    // And it still hears of a grant, when those that wait are answered or refused.
    await alice.api.grant('dave', 'read')
    await waitFor(() => knows('dave', 'read')(bob), 'bob knows of it', 40_000)
  })
})

describe('admins of an earlier release among them, which keep no record of what others knew (#657)', () => {
  const inFull = ({ api }) => api.toJSON().elements.filter(({ element }) => JSON.parse(element).after).length
  const transfers = (links) => links.sent.filter(({ data }) => data.page || data.want).length

  it('they have the same rights, and nobody goes on sending the log, nor when they connect again', { timeout: 60_000 }, async (t) => {
    const { links, admins } = await createAdmins(t, 4, { records: 300, old: [1, 3] })
    await admins[2].api.revoke('someone', 'extra-7')
    await waitFor(() => admins.every((admin) => !knows('someone', 'extra-7')(admin)), 'all know that it was revoked')
    await admins[1].api.revoke('someone', 'extra-8')
    await waitFor(() => admins.every((admin) => !knows('someone', 'extra-8')(admin)), 'all know that too')
    await sleep(2000)
    links.sent.length = 0
    await sleep(3000)
    assert.equal(transfers(links), 0)
    for (const [i, a] of admins.entries()) for (const b of admins.slice(i + 1)) { links.disconnect(a.podId, b.podId); links.connect(a.podId, b.podId) }
    await sleep(3000)
    // Each tells the revocations and who is an admin again, as ever (6 of 306 records). Nobody asks for the log.
    assert.ok(links.sent.some(({ data }) => data.have))
    assert.deepEqual(links.sent.filter(({ data }) => data.want || data.orSet?.elements.length > 6), [])
  })

  it('one that has the log from them only gets the rest from the first one that has it', { timeout: 60_000 }, async (t) => {
    const { links, admins } = await createAdmins(t, 3, { records: 50, old: [1] })
    const [first, old, last] = admins
    links.disconnect(first.podId, last.podId)
    await first.api.revoke('someone', 'extra-7').catch(() => {})
    await waitFor(() => !knows('someone', 'extra-7')(old), 'the old one knows')
    old.api.syncWith(last.podId).catch(() => {})
    await waitFor(() => !knows('someone', 'extra-7')(last), 'the last one knows')
    assert.equal(inFull(last), inFull(first) - 1)
    links.connect(first.podId, last.podId)
    await waitFor(() => inFull(last) === inFull(first), 'it has the whole records')
    assert.equal(last.api.toJSON().elements.length, first.api.toJSON().elements.length)
    await sleep(2000)
    links.sent.length = 0
    await sleep(3000)
    assert.equal(transfers(links), 0)
  })
})
