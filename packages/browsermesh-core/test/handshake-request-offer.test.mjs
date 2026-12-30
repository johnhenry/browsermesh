// Run with: node --import ./test/_setup-globals.mjs --test test/handshake-request-offer.test.mjs
//
// Only the lower pod id of a pair may send an offer (the glare tie-break). These tests cover the other
// side of that rule: the higher id must still be able to call a pod that is online and only listening, by
// asking it to offer (#507). The signalling server is the double that follows the real server's rules.
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { SignalingClient, HandshakeCoordinator } from '../src/handshake.mjs'
import { SignalingDouble, createDoubleNetwork } from '../../../tests/support/signaling-double.mjs'

const URL_ = 'ws://signal.test'
const LO = 'pod-aaaa'
const HI = 'pod-bbbb'
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

const signalers = []
afterEach(() => { for (const s of signalers.splice(0)) s.disconnect() })

function network(server = new SignalingDouble()) {
  const net = createDoubleNetwork()
  net.add(URL_, server)
  const frames = (type) => server.received.filter(({ data }) => data.type === type)
  return { net, server, frames }
}

/** Offers cross the wire on connect(), which resolves only once the answer is back, as WebRTC's does. */
function transportFactory({ failConnect = 0 } = {}) {
  const calls = { negotiate: 0, create: 0 }
  const make = (signaler, remotePodId) => ({
    type: 'webrtc',
    async connect() {
      if (failConnect-- > 0) throw new Error('negotiation failed')
      const answered = new Promise((resolve) => {
        const off = signaler.onAnswer((_data, from) => { if (from === remotePodId) { off(); resolve() } })
      })
      signaler.sendOffer(remotePodId, { type: 'offer', sdp: 'o' })
      await answered
    },
    async handleOffer(offer) {
      assert.equal(offer.type, 'offer')
      signaler.sendAnswer(remotePodId, { type: 'answer', sdp: 'a' })
    },
    onClose() {},
  })
  return {
    calls,
    async negotiate(_local, remotePodId, signaler) { calls.negotiate++; return make(signaler, remotePodId) },
    async create(_type, { remotePodId, signaler }) { calls.create++; return make(signaler, remotePodId) },
  }
}

async function pod(net, id, { listen = true, factory = transportFactory() } = {}) {
  const signaler = new SignalingClient({ url: URL_, localPodId: id, waitForRegistration: true, _WebSocket: net.WebSocket })
  await signaler.connect()
  signalers.push(signaler)
  const coord = new HandshakeCoordinator({ localPodId: id, signalingClient: signaler, transportFactory: factory })
  const incoming = []
  coord.on('incoming', (e) => incoming.push(e))
  if (listen) {
    coord.onIncomingConnection(({ remotePodId, offer }) => coord.acceptConnection(remotePodId, offer))
  }
  return { coord, signaler, incoming, calls: factory.calls }
}

describe('HandshakeCoordinator: the higher id dials a pod that only listens (#507)', () => {
  it('connects, with the lower id still the only one that offers', async () => {
    const { net, frames } = network()
    const lo = await pod(net, LO)
    const hi = await pod(net, HI)

    const { sessionInfo } = await hi.coord.connectToPeer(LO, { timeout: 500 })

    assert.equal(sessionInfo.remotePodId, LO)
    assert.deepEqual(frames('offer').map((f) => f.podId), [LO])
    assert.deepEqual(lo.calls, { negotiate: 1, create: 0 })
    assert.deepEqual(hi.calls, { negotiate: 0, create: 1 })
  })

  it('the lower id dials a pod that only listens as before, and asks for nothing', async () => {
    const { net, frames } = network()
    const lo = await pod(net, LO)
    await pod(net, HI)
    await lo.coord.connectToPeer(HI, { timeout: 500 })
    assert.deepEqual(frames('offer').map((f) => f.podId), [LO])
    assert.equal(frames('signal').length, 0)
  })

  for (const first of ['lower', 'higher']) {
    it(`both dial at once (${first} id first): one offer, one connection`, async () => {
      const { net, frames } = network()
      const lo = await pod(net, LO)
      const hi = await pod(net, HI)
      const dials = [() => lo.coord.connectToPeer(HI, { timeout: 500 }), () => hi.coord.connectToPeer(LO, { timeout: 500 })]
      if (first === 'higher') dials.reverse()
      await Promise.all(dials.map((dial) => dial()))
      await tick()
      assert.deepEqual(frames('offer').map((f) => f.podId), [LO])
      assert.deepEqual(lo.calls, { negotiate: 1, create: 0 })
      assert.deepEqual(hi.calls, { negotiate: 0, create: 1 })
    })
  }

  it('duplicate requests, during and after the negotiation, start nothing more', async () => {
    const { net, frames } = network()
    const lo = await pod(net, LO)
    const hi = await pod(net, HI)
    const [a, b] = await Promise.all([
      hi.coord.connectToPeer(LO, { timeout: 500 }),
      hi.coord.connectToPeer(LO, { timeout: 500 }),
    ])
    assert.equal(a, b)
    hi.signaler.requestOffer(LO)
    await tick()
    assert.ok(frames('signal').length >= 2, 'the requests really were duplicated')
    assert.equal(frames('offer').length, 1)
    assert.deepEqual(lo.calls, { negotiate: 1, create: 0 })
  })

  it('the message that an offer failed reaches the other pod, with the offer it is about, and is not taken for a request', async () => {
    const { net } = network()
    const lo = await pod(net, LO)
    const hi = await pod(net, HI)
    const heard = []
    lo.signaler.onOfferFailed((data, from) => heard.push([data.iceUfrag, from]))
    hi.signaler.sendOfferFailed(LO, 'abcd')
    await tick()
    assert.deepEqual([heard, lo.incoming], [[['abcd', HI]], []])
  })

  it('an offline peer: the dial times out, and a later one succeeds', async () => {
    const { net } = network()
    const hi = await pod(net, HI)
    await assert.rejects(hi.coord.connectToPeer(LO, { timeout: 25 }), /Timed out waiting for pod-aaaa's offer/)
    await pod(net, LO)
    await hi.coord.connectToPeer(LO, { timeout: 500 })
  })

  it('a request is an incoming connection: a pod that does not accept it never offers', async () => {
    const { net, frames } = network()
    const lo = await pod(net, LO, { listen: false })
    const hi = await pod(net, HI)
    await assert.rejects(hi.coord.connectToPeer(LO, { timeout: 25 }), /Timed out/)
    assert.deepEqual(lo.incoming, [{ remotePodId: HI, offer: { type: 'request-offer' } }])
    assert.equal(frames('offer').length, 0)
  })

  it('the higher id ignores a request: the tie-break does not move', async () => {
    const { net, frames } = network()
    const lo = await pod(net, LO)
    const hi = await pod(net, HI)
    lo.signaler.requestOffer(HI)
    await tick()
    assert.equal(frames('offer').length, 0)
    assert.deepEqual(hi.calls, { negotiate: 0, create: 0 })
  })

  it('a negotiation that fails on request is no unhandled rejection, and can be requested again', async () => {
    const { net } = network()
    await pod(net, LO, { factory: transportFactory({ failConnect: 1 }) })
    const hi = await pod(net, HI)
    // node:test fails the test on an unhandled rejection.
    await assert.rejects(hi.coord.connectToPeer(LO, { timeout: 50 }), /Timed out/)
    await hi.coord.connectToPeer(LO, { timeout: 500 })
  })
})

describe('HandshakeCoordinator: a request nobody understands (#507)', () => {
  it('an older client ignores it: the dial times out as before, and the other direction works', async () => {
    const { net } = network()
    // An older release: listens for offers and answers, and knows nothing of `signal`.
    const old = new SignalingClient({ url: URL_, localPodId: LO, waitForRegistration: true, _WebSocket: net.WebSocket })
    await old.connect()
    signalers.push(old)
    const hi = await pod(net, HI)
    await assert.rejects(hi.coord.connectToPeer(LO, { timeout: 25 }), /Timed out waiting/)

    old.sendOffer(HI, { type: 'offer', sdp: 'o' })
    await tick()
    assert.equal((await hi.coord.connectToPeer(LO, { timeout: 50 })).sessionInfo.remotePodId, LO)
  })

  it('a server that refuses to forward it: the same', async () => {
    class Refusing extends SignalingDouble {
      async receive(ws, data) {
        if (data.type !== 'signal') return super.receive(ws, data)
        ws._serverSend({ type: 'error', message: 'unknown message type: signal' })
      }
    }
    const { net } = network(new Refusing())
    const lo = await pod(net, LO)
    const hi = await pod(net, HI)
    await assert.rejects(hi.coord.connectToPeer(LO, { timeout: 25 }), /Timed out waiting/)
    await lo.coord.connectToPeer(HI, { timeout: 500 })
  })

  it('other `signal` messages are not requests', async () => {
    const { net } = network()
    const lo = await pod(net, LO, { listen: false })
    const hi = await pod(net, HI)
    hi.signaler.send(LO, 'signal', { envelope: { type: 'x' } })
    hi.signaler.send(LO, 'signal', { signal: 'something-else' })
    await tick()
    assert.deepEqual(lo.incoming, [])
  })

  it('a signaler without requestOffer(), or one that cannot send now, still waits', async () => {
    const base = { onOffer() {} }
    for (const signalingClient of [base, { ...base, requestOffer() { throw new Error('SignalingClient not connected') } }]) {
      const coord = new HandshakeCoordinator({ localPodId: HI, signalingClient, transportFactory: transportFactory() })
      await assert.rejects(coord.connectToPeer(LO, { timeout: 25 }), /Timed out waiting/)
    }
  })
})

describe('HandshakeCoordinator: the signalling server refuses the registration (#683)', () => {
  /** Looks at the messages only after a while, as over a network, and in their order. */
  class Slow extends SignalingDouble {
    receive(ws, data) {
      const handle = () => super.receive(ws, data)
      ws.last = (ws.last ?? tick(10)).then(handle)
      return ws.last
    }
  }
  /** A pod that dials as soon as connect() resolves, which is before the server has said anything. */
  const early = async (net, id, factory = transportFactory()) => {
    const signaler = new SignalingClient({ url: URL_, localPodId: id, _WebSocket: net.WebSocket })
    signalers.push(signaler)
    const coord = new HandshakeCoordinator({ localPodId: id, signalingClient: signaler, transportFactory: factory })
    coord.onIncomingConnection(({ remotePodId, offer }) => coord.acceptConnection(remotePodId, offer))
    await signaler.connect()
    return { signaler, coord, calls: factory.calls }
  }
  const refused = (e) => {
    assert.equal(e.code, 'REGISTRATION_REFUSED')
    assert.match(e.message, /podId already registered/)
    assert.equal(e.cause.message, 'podId already registered')
    return true
  }

  for (const [name, me, other] of [['the side that offers', LO, HI], ['the side that asks for an offer', HI, LO]]) {
    it(`${name}: every dial under way ends at once, and so does the next one`, async () => {
      const { net } = network(new Slow())
      await pod(net, other)
      const first = await pod(net, me) // has the id
      const second = await early(net, me)
      const dials = [second.coord.connectToPeer(other), second.coord.connectToPeer(other, { timeout: 60_000 })]
      assert.equal(second.signaler.connected, true, 'not refused yet')
      for (const dial of dials) await assert.rejects(dial, refused)
      assert.equal(second.signaler.connected, false)
      await assert.rejects(second.coord.connectToPeer(other), refused)

      first.signaler.disconnect()
      await second.signaler.connect()
      assert.equal(second.signaler.refusal, null)
      assert.equal((await second.coord.connectToPeer(other, { timeout: 500 })).sessionInfo.remotePodId, other)
    })
  }

  it('a dial of a direct endpoint does not need the server', async () => {
    const { net } = network(new Slow())
    await pod(net, LO)
    const transport = { type: 'wsh-ws', state: 'connected', onClose() {} }
    const { coord, signaler } = await early(net, LO, { async negotiate(_me, _other, _signaler, endpoints) { assert.ok(endpoints['wsh-ws']); return transport } })
    await tick(40)
    assert.equal(signaler.refusal.code, 'REGISTRATION_REFUSED')
    assert.equal((await coord.connectToPeer(HI, { endpoints: { 'wsh-ws': { url: 'ws://direct.test' } } })).transport, transport)
  })

  it('a dial that has not sent its offer yet also says so', async () => {
    const { net } = network(new Slow())
    await pod(net, HI)
    await pod(net, LO)
    const factory = transportFactory()
    const { negotiate } = factory
    factory.negotiate = async (...args) => { await tick(40); return negotiate(...args) }
    const second = await early(net, LO, factory)
    await assert.rejects(second.coord.connectToPeer(HI), refused)
  })

  it('a connection that is there, or whose answer has come, goes on', async () => {
    const { net } = network(new Slow())
    await pod(net, HI)
    await pod(net, 'pod-cccc')
    const factory = transportFactory()
    const { negotiate } = factory
    let open
    factory.negotiate = async (...args) => { // to pod-cccc: opens some time after the answer
      const transport = await negotiate(...args)
      if (args[1] !== HI) { const { connect } = transport; transport.connect = async () => { await connect.call(transport); await new Promise((r) => { open = r }) } }
      return transport
    }
    const a = await early(net, LO, factory)
    const there = await a.coord.connectToPeer(HI, { timeout: 500 })
    const underWay = a.coord.connectToPeer('pod-cccc', { timeout: 500 })
    await tick(40)
    a.signaler.disconnect()
    await pod(net, LO) // takes the id
    await a.signaler.connect()
    a.signaler.sendOffer('pod-cccc', { type: 'offer', sdp: 'o' })
    a.signaler.sendOffer(HI, { type: 'offer', sdp: 'o' })
    await tick(40)
    assert.deepEqual(a.signaler.refusal.undelivered, ['pod-cccc', HI])
    open()
    assert.equal((await underWay).sessionInfo.remotePodId, 'pod-cccc')
    assert.equal(await a.coord.connectToPeer(HI), there)
  })

  it('an error of the server before `registered` is no refusal while the connection stays, nor is a lost connection', async () => {
    const { net } = network(new Slow())
    const seen = []
    const { signaler } = await early(net, LO)
    signaler.onRegistrationRefused((e) => seen.push(e))
    net.sockets[0]._serverSend({ type: 'registration-refused' }) // not a message type of the server
    await tick()
    signaler.disconnect()

    const silent = network({ connect() {}, disconnect() {}, receive() {} })
    const c = await early(silent.net, LO)
    c.signaler.onRegistrationRefused((e) => seen.push(e))
    silent.net.sockets[0]._serverSend({ type: 'error', message: 'something' })
    await tick()
    assert.equal(c.signaler.connected, true)
    assert.equal(c.signaler.refusal, null)
    c.signaler.disconnect()
    assert.equal(c.signaler.refusal, null)
    await c.signaler.connect()
    silent.net.sockets[1]._serverClose(1006)
    await tick()
    assert.equal(c.signaler.refusal, null)
    assert.deepEqual(seen, [])
  })

  it('a refusal with a code of the server: the same, with the refusal as `cause`', async () => {
    const { net } = network(new Slow({ mode: 'authenticated' }))
    const { coord, signaler } = await early(net, LO)
    await assert.rejects(coord.connectToPeer(HI), (e) => e.code === 'REGISTRATION_REFUSED' && e.cause === signaler.lastAuthError && e.cause.code === 'auth-required')
  })
})

describe('SignalingClient: what the server says about other pods (#691)', () => {
  it('onPeerAbsent() and onPeerRegistered() name the pod, until unsubscribed; a message for a pod that is not there counts as absent', async () => {
    const { net } = network()
    const a = await pod(net, LO)
    const seen = []
    const offs = [a.signaler.onPeerAbsent((podId) => seen.push(['absent', podId])), a.signaler.onPeerRegistered((podId) => seen.push(['registered', podId]))]
    a.signaler.sendOffer(HI, { type: 'offer', sdp: 'o' })
    await tick()
    const b = await pod(net, HI)
    await tick()
    b.signaler.disconnect()
    await tick()
    assert.deepEqual(seen, [['absent', HI], ['registered', HI], ['absent', HI]])
    for (const off of offs) off()
    await pod(net, HI)
    await tick()
    assert.equal(seen.length, 3)
  })
})
