/**
 * PeerNode sessions follow their transport.
 *
 * - One transport object is one session: adopting it again (a peer that started over on the same connection) must not
 *   add a second session, or every inbound message is delivered once per session.
 * - A session whose transport reports itself closed is not active any more: `hasActiveSession` and `sendTo` stop
 *   counting it, so a dialler is not told "linked" about a link that is gone.
 *
 * Run: node --import ./test/_setup-globals.mjs --test test/peer-node-sessions.test.mjs
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { PeerNode } from '../src/peer-node.mjs'
import { PeerRegistry } from '../src/peer-registry.mjs'
import { IdentityWallet, MeshIdentityManager, MeshPeerManager, TrustGraph, MeshACL } from '@johnhenry/browsermesh-core'

async function bootedNode(label, extra = {}) {
  const identityManager = new MeshIdentityManager({})
  const wallet = new IdentityWallet({ identityManager })
  const { podId } = await wallet.createIdentity(label)
  const registry = new PeerRegistry({ localPodId: podId, peerManager: new MeshPeerManager({}), trustGraph: new TrustGraph(), acl: new MeshACL({ owner: podId }) })
  const node = new PeerNode({ wallet, registry, ...extra })
  await node.boot()
  return node
}

/** A transport the test drives by hand. Like the real ones, it is `closed` by the time it says so (unless it says it only dropped). */
function fakeTransport({ finishes = true } = {}) {
  const t = {
    sent: [],
    messageCbs: [],
    closeCbs: [],
    state: 'connected',
    send(data) { t.sent.push(data) },
    onMessage(cb) { t.messageCbs.push(cb) },
    onClose(cb) { t.closeCbs.push(cb) },
    receive(data) { for (const cb of t.messageCbs) cb(data) },
    close() { t.state = finishes ? 'closed' : 'disconnected'; for (const cb of t.closeCbs) cb() },
  }
  return t
}

describe('a peer that started over on the connection it had', () => {
  it('adopting with `restarted` says so once, as `peer:transport-restart`; adopting a first connection says nothing', async () => {
    const node = await bootedNode('a')
    const seen = []
    node.on('peer:transport-restart', (e) => seen.push(e))
    const transport = fakeTransport()
    const first = await node.adoptIncomingSession('peer-x', transport, 'webrtc', { restarted: false })
    assert.deepEqual(seen, [])
    const again = await node.adoptIncomingSession('peer-x', transport, 'webrtc', { restarted: true })
    assert.equal(again.sessionId, first.sessionId, 'the session is the same one (one transport, one session)')
    assert.deepEqual(seen, [{ pubKey: 'peer-x', sessionId: first.sessionId, transport: 'webrtc', connectionId: 'default' }])
    await node.adoptIncomingSession('peer-x', transport, 'webrtc') // the option is optional: nothing more is said
    assert.equal(seen.length, 1)
  })
})

describe('one transport, one session', () => {
  it('adopting the same transport again returns the same session and delivers each message once', async () => {
    const node = await bootedNode('a')
    const transport = fakeTransport()
    const first = await node.adoptIncomingSession('peer-x', transport, 'webrtc')
    const second = await node.adoptIncomingSession('peer-x', transport, 'webrtc')
    assert.equal(second.sessionId, first.sessionId)
    assert.equal(node.sessionsFor('peer-x').length, 1)
    const got = []
    node.onIncomingData((from, data) => got.push([from, data]))
    transport.receive('hello')
    assert.deepEqual(got, [['peer-x', 'hello']])
  })

  it('two different transports are two sessions, as before (one per path)', async () => {
    const node = await bootedNode('a')
    await node.adoptIncomingSession('peer-x', fakeTransport(), 'webrtc')
    await node.adoptIncomingSession('peer-x', fakeTransport(), 'wsh')
    assert.equal(node.sessionsFor('peer-x').length, 2)
  })

  it('connectToPeer with a transport that already has a session returns that session', async () => {
    const transport = fakeTransport()
    const dialler = await bootedNode('a', { transportNegotiator: { negotiate: async () => transport } })
    await dialler.adoptIncomingSession('peer-x', transport, 'webrtc')
    const again = await dialler.connectToPeer('peer-x', { webrtc: 'peer-x' })
    assert.equal(dialler.sessionsFor('peer-x').length, 1)
    assert.equal(again.sessionId, dialler.sessionsFor('peer-x')[0].sessionId)
  })
})

describe('a session whose transport closed is not active', () => {
  it('hasActiveSession turns false, sendTo refuses, and the event still fires', async () => {
    const node = await bootedNode('a')
    const transport = fakeTransport()
    await node.adoptIncomingSession('peer-x', transport, 'webrtc')
    const events = []
    node.on('peer:transport-close', (e) => events.push(e))
    assert.equal(node.hasActiveSession('peer-x'), true)
    transport.close()
    assert.equal(node.hasActiveSession('peer-x'), false)
    await assert.rejects(node.sendTo('peer-x', 'x'), /no active session/)
    assert.equal(events.length, 1)
    assert.equal(events[0].pubKey, 'peer-x')
    assert.deepEqual(node.sessionsFor('peer-x'), [])
  })

  it('a transport that only dropped and redials itself (a wsh link) keeps its session, as before', async () => {
    const node = await bootedNode('a')
    const link = fakeTransport({ finishes: false })
    await node.adoptIncomingSession('peer-x', link, 'wsh')
    const events = []
    node.on('peer:transport-close', (e) => events.push(e))
    link.close()
    assert.equal(events.length, 1, 'the event still fires')
    assert.equal(node.hasActiveSession('peer-x'), true)
    link.state = 'connected'
    await node.sendTo('peer-x', 'after the redial')
    assert.deepEqual(link.sent, ['after the redial'])
  })

  it('a transport that does not say what state it is in keeps its session, as before', async () => {
    const node = await bootedNode('a')
    const bare = { send() {}, onMessage() {}, onClose(cb) { bare.fire = cb } }
    await node.adoptIncomingSession('peer-x', bare, 'inmemory')
    bare.fire()
    assert.equal(node.hasActiveSession('peer-x'), true)
  })

  it('another live session of the same peer keeps the peer reachable', async () => {
    const node = await bootedNode('a')
    const dead = fakeTransport()
    const live = fakeTransport()
    await node.adoptIncomingSession('peer-x', dead, 'webrtc')
    await node.adoptIncomingSession('peer-x', live, 'wsh')
    dead.close()
    assert.equal(node.hasActiveSession('peer-x'), true)
    await node.sendTo('peer-x', 'x')
    assert.deepEqual(live.sent, ['x'])
  })

  it('a new session for the same peer after the close is a normal active session', async () => {
    const node = await bootedNode('a')
    const old = fakeTransport()
    await node.adoptIncomingSession('peer-x', old, 'webrtc')
    old.close()
    const fresh = fakeTransport()
    await node.adoptIncomingSession('peer-x', fresh, 'webrtc')
    assert.equal(node.hasActiveSession('peer-x'), true)
    await node.sendTo('peer-x', 'y')
    assert.deepEqual(fresh.sent, ['y'])
    assert.deepEqual(old.sent, [])
  })
})

/** Like `WebRTCTransport` without an adapter. */
function bareTransport() {
  const cbs = { message: [], close: [], error: [] }
  return {
    state: 'connected',
    send() {},
    on(event, cb) { cbs[event].push(cb) }, // any other event throws, as in WebRTCTransport
    fire(event, data) { for (const cb of cbs[event]) cb(data) },
  }
}

describe('a transport with on(event, cb) and without onMessage(), onClose() and onError() (#563)', () => {
  it('its messages and errors reach the node, and its session ends when it closes', async () => {
    const node = await bootedNode('a')
    const seen = []
    node.onIncomingData((pubKey, data) => seen.push([pubKey, data]))
    node.on('peer:transport-error', (e) => seen.push(['error', e.error]))
    node.on('peer:transport-close', (e) => seen.push(['close', e.pubKey]))
    const transport = bareTransport()
    await node.adoptIncomingSession('peer-x', transport, 'webrtc')
    transport.fire('message', 'hello')
    transport.fire('error', new Error('lost'))
    assert.equal(node.hasActiveSession('peer-x'), true)
    transport.state = 'closed'
    transport.fire('close', { local: false })
    assert.deepEqual(seen, [['peer-x', 'hello'], ['error', 'lost'], ['close', 'peer-x']])
    assert.equal(node.hasActiveSession('peer-x'), false)
    await assert.rejects(node.sendTo('peer-x', 'more'), /no active session/)
  })

  it('a transport with one of those methods is not listened to with on() as well', async () => {
    const node = await bootedNode('a')
    const seen = []
    node.onIncomingData((_pubKey, data) => seen.push(data))
    const transport = Object.assign(fakeTransport(), { on() { throw new Error('not needed') } })
    await node.adoptIncomingSession('peer-x', transport, 'webrtc')
    transport.receive('hello')
    assert.deepEqual(seen, ['hello'])
  })

  it('connectToPeer: the same for a transport that the negotiator gives', async () => {
    const transport = Object.assign(bareTransport(), { type: 'webrtc' })
    const node = await bootedNode('a', { transportNegotiator: { negotiate: async () => transport } })
    const seen = []
    node.onIncomingData((pubKey, data) => seen.push([pubKey, data]))
    node.on('peer:transport-error', (e) => seen.push(['error', e.error]))
    node.on('peer:transport-close', (e) => seen.push(['close', e.pubKey]))
    await node.connectToPeer('peer-x', { webrtc: 'peer-x' })
    transport.fire('message', 'hello')
    transport.fire('error', new Error('lost'))
    assert.equal(node.hasActiveSession('peer-x'), true)
    transport.state = 'closed'
    transport.fire('close', { local: false })
    assert.deepEqual(seen, [['peer-x', 'hello'], ['error', 'lost'], ['close', 'peer-x']])
    assert.equal(node.hasActiveSession('peer-x'), false)
  })
})

describe('a session that has ended hears nothing more from its transport', () => {
  const kinds = {
    'an adapter': () => {
      const t = Object.assign(fakeTransport(), { errorCbs: [], onError(cb) { t.errorCbs.push(cb) }, fail() { for (const cb of t.errorCbs) cb(new Error('late')) } })
      return t
    },
    'a bare transport': () => {
      const t = Object.assign(bareTransport(), { receive: (data) => t.fire('message', data), fail: () => t.fire('error', new Error('late')), close() { t.state = 'closed'; t.fire('close', { local: true }) } })
      return t
    },
  }
  for (const [name, make] of Object.entries(kinds)) {
    async function watched() {
      const node = await bootedNode('a')
      const seen = []
      node.onIncomingData((_pubKey, data) => seen.push(data))
      node.on('peer:transport-error', () => seen.push('error'))
      node.on('peer:transport-close', () => seen.push('close'))
      const transport = make()
      await node.adoptIncomingSession('peer-x', transport, 'webrtc')
      return { node, seen, transport }
    }

    for (const [how, end, said] of [
      ['its close', ({ transport }) => transport.close(), ['close']],
      ['disconnectPeer()', ({ node }) => node.disconnectPeer('peer-x'), ['close']],
      ['removePeer()', ({ node }) => node.removePeer('peer-x'), []],
      ['shutdown()', ({ node }) => node.shutdown(), []],
    ]) {
      it(`${name}, after ${how}`, async () => {
        const all = await watched()
        await end(all)
        all.transport.receive('late')
        all.transport.fail()
        assert.deepEqual(all.seen, said)
      })
    }

    it(`${name}: adopted again after its session ended, it delivers each message once`, async () => {
      const { node, seen, transport } = await watched()
      node.removePeer('peer-x')
      await node.adoptIncomingSession('peer-x', transport, 'webrtc')
      transport.receive('hello')
      transport.close()
      transport.state = 'connected'
      await node.adoptIncomingSession('peer-x', transport, 'webrtc')
      transport.receive('again')
      assert.deepEqual(seen.filter((x) => x !== 'close'), ['hello', 'again'])
    })

    for (const [how, end] of [
      ['disconnectPeer()', (node) => node.disconnectPeer('peer-x')],
      ['removePeer()', (node) => node.removePeer('peer-x')],
      ['shutdown()', (node) => node.shutdown()],
    ]) {
      it(`${name} that closes a little after ${how}: the close is announced once, and nothing else`, async () => {
        const { node, seen, transport } = await watched()
        const close = transport.close
        transport.close = () => { transport.state = 'closing' } // like a WebSocketTransport
        await end(node)
        assert.deepEqual(seen, [])
        transport.receive('late')
        transport.fail()
        close()
        close()
        assert.deepEqual(seen, ['close'])
        assert.equal(node.hasActiveSession('peer-x'), false)
      })
    }
  }
})

describe('a transport that cannot carry a session leaves none (#585)', () => {
  const ways = {
    adoptIncomingSession: async (transport) => { const node = await bootedNode('a'); return { node, open: () => node.adoptIncomingSession('peer-x', transport, 'webrtc') } },
    connectToPeer: async (transport) => { const node = await bootedNode('a', { transportNegotiator: { negotiate: async () => transport } }); return { node, open: () => node.connectToPeer('peer-x', { webrtc: 'peer-x' }) } },
  }
  for (const [name, way] of Object.entries(ways)) {
    it(`${name}: a transport that is closed already is refused`, async () => {
      const transport = fakeTransport()
      transport.close()
      const { node, open } = await way(transport)
      await assert.rejects(open(), new RegExp(`^Error: ${name}: the transport to peer-x is closed already$`))
      assert.equal(node.hasActiveSession('peer-x'), false)
      assert.deepEqual(node.listSessions(), [])
      assert.notEqual(node.registry.getPeer('peer-x')?.status, 'connected')
    })

    it(`${name}: a transport that throws while the node starts to listen`, async () => {
      const transport = fakeTransport()
      transport.onError = () => { throw new Error('Unknown event: error') }
      const { node, open } = await way(transport)
      const seen = []
      node.onIncomingData((_, data) => seen.push(data))
      node.on('peer:transport-close', () => seen.push('closed'))
      await assert.rejects(open(), /Unknown event/)
      assert.equal(node.hasActiveSession('peer-x'), false)
      assert.deepEqual(node.listSessions(), [])
      assert.equal(node.registry.getPeer('peer-x')?.status, 'disconnected')
      transport.receive('late') // the listeners that were set say nothing
      transport.close()
      assert.deepEqual(seen, [])
    })
  }

  it('another session of the peer stays, and the peer stays connected', async () => {
    const node = await bootedNode('a')
    const live = fakeTransport()
    await node.adoptIncomingSession('peer-x', live, 'wsh')
    const broken = fakeTransport()
    broken.onMessage = () => { throw new Error('no') }
    await assert.rejects(node.adoptIncomingSession('peer-x', broken, 'webrtc'), /no/)
    assert.equal(node.registry.getPeer('peer-x').status, 'connected')
    await node.sendTo('peer-x', 'x')
    assert.deepEqual(live.sent, ['x'])
  })
})

describe('a session says whether the peer has proven its identity (#584)', () => {
  /** What each of the ways to ask says, and what comes with a message. */
  async function told(node, transport, { sessionId }) {
    let meta
    const off = node.onIncomingData((_, __, m) => { meta = m })
    transport.receive('x')
    off()
    const all = [node.getSession(sessionId), node.listSessions()[0], node.sessionsFor('peer-x')[0], meta].map((s) => s.identityProven)
    assert.equal(new Set(all).size, 1, JSON.stringify(all))
    return all[0]
  }

  for (const [name, provenPodId, option, expected] of [
    ['the transport does not say', undefined, undefined, false],
    ['the transport says null', null, undefined, false],
    ['the peer has proven this id', 'peer-x', undefined, true],
    ['the peer has proven another id', 'peer-y', undefined, false],
    ['the caller has checked the peer', undefined, true, true],
    ['the caller says no', 'peer-x', false, false],
  ]) {
    it(name, async () => {
      const node = await bootedNode('a')
      const transport = Object.assign(fakeTransport(), { provenPodId })
      const session = await node.adoptIncomingSession('peer-x', transport, 'webrtc', option === undefined ? {} : { identityProven: option })
      assert.equal(session.identityProven, expected)
      assert.equal(await told(node, transport, session), expected)
    })
  }

  it('connectToPeer, and a peer that starts over on the connection and has not proven its key again', async () => {
    const transport = Object.assign(fakeTransport(), { provenPodId: 'peer-x' })
    const node = await bootedNode('a', { transportNegotiator: { negotiate: async () => transport } })
    const session = await node.connectToPeer('peer-x', { webrtc: 'peer-x' })
    assert.equal(session.identityProven, true)
    transport.provenPodId = null
    assert.equal(await told(node, transport, session), false)
  })
})
