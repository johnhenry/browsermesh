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
