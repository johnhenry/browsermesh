// Run with: node --import ./test/_setup-globals.mjs --test test/webrtc-redial.test.mjs
//
// A dial of the WebRTC adapter goes on until its time is over (#695): the offer is sent again every few seconds, a peer that
// started over since is offered a fresh one, and a signalling transport that has given up ends the dial with the reason.
// The connections are a model: an answer carries the certificate of the page that made it and fits one offer only.
import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'

import { createWebRTCTransportFactory, OFFER_RESEND_MS } from '../src/webrtc-negotiator.mjs'
import { MeshSignalingChannel } from '../src/signaling.mjs'
import { shareTransport } from '../src/mesh-dht.mjs'

await import('@johnhenry/browsermesh-transport') // the adapter loads it when it first needs it, which the turns below do not wait for

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'setInterval'] }))
afterEach(() => mock.timers.reset())

const turns = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }
const later = async (ms) => { await turns(); for (let t = 0; t < ms; t += 500) { mock.timers.tick(500); await turns() } }

/** The dialling side `me` and a peer `far` that answers as `page` does; `page` is null while nobody is there. */
function setup() {
  const w = { page: null, sent: [], offers: 0, transport: null }
  const states = []
  const conn = {
    remotePodId: 'far', isOpen: false, state: 'new', bindingFailure: null, offer: null, certificate: null,
    onIceCandidate() {}, onClose() {}, onError() {}, onMessage() {}, send() {}, close() {},
    onStateChange(cb) { states.push(cb) },
    async createOffer() { w.offers += 1; conn.offer = `offer ${w.offers}`; conn.certificate = null; return { type: 'offer', sdp: conn.offer } },
    async handleAnswer({ sdp }) {
      const [first, certificate] = sdp.split('\r\n')
      if (first !== `to ${conn.offer}` || conn.certificate) throw new Error(`answer "${first}" does not fit ${conn.offer}`)
      conn.certificate = certificate
      w.open()
    },
  }
  w.open = () => {
    if (!w.page?.connects || conn.certificate !== `a=fingerprint:sha-256 ${w.page.name} ${conn.offer}`) return
    conn.isOpen = true
    conn.state = 'connected'
    for (const cb of states) cb('connected')
  }
  let receive
  w.transport = {
    refusal: null,
    send(m) {
      w.sent.push(`${m.type} ${m.payload.sdp}`)
      const page = w.page
      if (!page || w.transport.refusal) return
      setImmediate(() => receive({ type: 'webrtc-answer', from: 'far', to: 'me', connectionId: m.connectionId, payload: { type: 'answer', sdp: `to ${m.payload.sdp}\r\na=fingerprint:sha-256 ${page.name} ${m.payload.sdp}` } }))
    },
    onMessage(cb) { receive = cb },
  }
  const signaling = new MeshSignalingChannel({ localPodId: 'me', transport: shareTransport(w.transport) })
  w.dial = createWebRTCTransportFactory({ localPodId: 'me', signaling, meshManager: { async connectToPeer() { return conn }, getConnection() { return conn } } })
  return w
}

describe('a dial whose peer is not there, or starts over', { timeout: 10_000 }, () => {
  it('a peer that comes later and only listens gets the offer, and the dial comes back with the connection', async () => {
    const w = setup()
    const dial = w.dial('far')
    await turns()
    w.page = { name: 'A', connects: true }
    await later(OFFER_RESEND_MS)
    assert.equal((await dial).state, 'connected')
    assert.deepEqual(w.sent, ['webrtc-offer offer 1', 'webrtc-offer offer 1'])
    await later(OFFER_RESEND_MS * 3)
    assert.equal(w.sent.length, 2, 'nothing is sent after the dial')
  })

  it('a page that answered and was reloaded gets a fresh offer', async () => {
    const w = setup()
    w.page = { name: 'A', connects: false }
    const dial = w.dial('far')
    await turns()
    w.page = { name: 'B', connects: true }
    await later(OFFER_RESEND_MS)
    assert.equal((await dial).state, 'connected')
    assert.deepEqual(w.sent, ['webrtc-offer offer 1', 'webrtc-offer offer 1', 'webrtc-offer offer 2'])
  })

  it('a handshake that is only slow is left alone', async () => {
    const w = setup()
    w.page = { name: 'A', connects: false }
    const dial = w.dial('far')
    await later(OFFER_RESEND_MS * 4)
    assert.equal(w.offers, 1)
    w.page.connects = true
    w.open()
    assert.equal((await dial).state, 'connected')
  })

  it('the times of the dial stay what they were', async () => {
    for (const [page, reason] of [[null, /timed out waiting for an answer$/], [{ name: 'A', connects: false }, /did not open in time/]]) {
      const w = setup()
      w.page = page
      let error
      w.dial('far').catch((e) => { error = e })
      await later(14_500)
      assert.equal(error, undefined)
      await later(500)
      assert.match(error.message, reason)
      const { length } = w.sent
      await later(OFFER_RESEND_MS * 3)
      assert.equal(w.sent.length, length)
    }
  })
})

describe('a dial while the signalling server does not let this node in', { timeout: 10_000 }, () => {
  const refused = (final) => Object.assign(new Error('the server refused the registration: podId already registered'), { code: 'REGISTRATION_REFUSED', final })

  it('fails at once when the transport has given up, also when that happens during the dial', async () => {
    const w = setup()
    w.transport.refusal = refused(true)
    await assert.rejects(w.dial('far'), { code: 'REGISTRATION_REFUSED' })
    assert.equal(w.offers, 0)

    w.transport.refusal = refused(false)
    const dial = assert.rejects(w.dial('far'), { code: 'REGISTRATION_REFUSED' })
    await turns()
    w.transport.refusal = refused(true)
    await later(OFFER_RESEND_MS)
    await dial
  })

  it('goes on while the transport still tries, and says why if it fails', async () => {
    const w = setup()
    w.page = { name: 'A', connects: true }
    w.transport.refusal = refused(false)
    const dial = w.dial('far')
    await later(OFFER_RESEND_MS + 500)
    w.transport.refusal = null
    await later(OFFER_RESEND_MS)
    assert.equal((await dial).state, 'connected')

    const v = setup()
    v.transport.refusal = refused(false)
    const failed = assert.rejects(v.dial('far'), /timed out waiting for an answer \(the server refused the registration: podId already registered\)/)
    await later(15_000)
    await failed
  })
})
