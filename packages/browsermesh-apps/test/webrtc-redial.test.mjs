// Run with: node --import ./test/_setup-globals.mjs --test test/webrtc-redial.test.mjs
//
// A dial of the WebRTC adapter goes on until its time is over (#695): the offer is sent again when the signalling server says that the
// peer has registered, a peer that had answered before is offered a fresh one, and a signalling transport that has given up ends the dial with the reason.
// The connections are a model: an answer carries the certificate of the page that made it and fits one offer only.
import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'

import { createWebRTCTransportFactory, GLARE_RESEND_MS, OFFER_RETRY_MS, REPEAT_DELAY_MS } from '../src/webrtc-negotiator.mjs'
import { MeshSignalingChannel } from '../src/signaling.mjs'
import { shareTransport } from '../src/mesh-dht.mjs'

await import('@johnhenry/browsermesh-transport') // the adapter loads it when it first needs it, which the turns below do not wait for

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] }))
afterEach(() => mock.timers.reset())

const turns = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }
const later = async (ms) => { await turns(); for (let t = 0; t < ms; t += 500) { mock.timers.tick(500); await turns() } }

/** The dialling side `me` and a peer `far` that answers as `page` does; `page` is null while nobody is there. */
function setup(me = 'me') {
  const w = { page: null, sent: [], offers: 0, transport: null }
  const states = []
  const conn = {
    remotePodId: 'far', isOpen: false, state: 'new', bindingFailure: null, offer: null, certificate: null,
    onIceCandidate(cb) { w.candidate = cb }, onClose() {}, onError() {}, onMessage() {}, send() {}, close() {},
    onStateChange(cb) { states.push(cb) },
    async createOffer() { w.offers += 1; conn.offer = `offer ${w.offers}`; conn.certificate = null; return { type: 'offer', sdp: conn.offer } },
    async handleOffer({ sdp }) {
      const { offers } = w
      await turns(1)
      if (sdp === 'refused') throw new Error('refused')
      if (w.offers !== offers) throw Object.assign(new Error('Superseded'), { superseded: true })
      conn.offer = null
      if (w.page?.connects !== false) setImmediate(() => { conn.isOpen = true; conn.state = 'connected'; for (const cb of states) cb('connected') })
      return { type: 'answer', sdp: `to ${sdp}` }
    },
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
  w.conn = conn
  w.connect = () => { conn.isOpen = true; conn.state = 'connected'; for (const cb of states) cb('connected') }
  let receive
  w.answer = (offer, page = w.page) => receive({ type: 'webrtc-answer', from: 'far', to: me, payload: { type: 'answer', sdp: `to ${offer}\r\na=fingerprint:sha-256 ${page.name} ${offer}` } })
  w.offerFrom = (sdp = 'theirs') => receive({ type: 'webrtc-offer', from: 'far', to: me, payload: { type: 'offer', sdp, glare: 1 } })
  const registered = new Set()
  const absent = new Set()
  w.absent = (id = 'far') => { for (const cb of absent) cb(id) }
  w.register = (page, id = 'far') => { if (page) w.page = page; for (const cb of registered) cb(id) }
  w.transport = {
    refusal: null,
    onPeerRegistered(cb) { registered.add(cb); return () => registered.delete(cb) },
    onPeerAbsent(cb) { absent.add(cb); return () => absent.delete(cb) },
    send(m) {
      if (w.transport.refusal) return false
      if (m.type === 'webrtc-ice') { w.sent.push(`${m.type} ${m.payload}`); return true }
      w.sent.push(`${m.type} ${m.payload.sdp}`)
      const page = w.page
      if (page && m.type === 'webrtc-offer') setImmediate(() => w.answer(m.payload.sdp, page))
      return true
    },
    onMessage(cb) { receive = cb },
  }
  const signaling = new MeshSignalingChannel({ localPodId: me, transport: shareTransport(w.transport) })
  w.dial = createWebRTCTransportFactory({ localPodId: me, signaling, meshManager: { async connectToPeer() { return conn }, getConnection() { return conn } } })
  return w
}

describe('a dial whose peer is not there, or starts over', { timeout: 10_000 }, () => {
  it('a peer that comes later and only listens gets a fresh offer, and the dial comes back with the connection', async () => {
    const w = setup()
    const dial = w.dial('far')
    await turns()
    w.candidate('candidate 1')
    w.absent('another')
    w.register(null)
    w.absent()
    w.register(null, 'another')
    await turns()
    assert.equal(w.sent.length, 2)
    w.register({ name: 'A', connects: true })
    await later(REPEAT_DELAY_MS)
    assert.equal((await dial).state, 'connected')
    assert.deepEqual(w.sent, ['webrtc-offer offer 1', 'webrtc-ice candidate 1', 'webrtc-offer offer 2'])
    w.register({ name: 'B', connects: true })
    await later(5000)
    assert.equal(w.sent.length, 3, 'nothing is sent after the dial')
  })

  it('an offer that crossed the message that the page is there is not sent twice', async () => {
    const w = setup()
    const dial = w.dial('far')
    await turns()
    w.register()
    await turns()
    w.answer('offer 1', w.page = { name: 'A', connects: false })
    await later(GLARE_RESEND_MS * 3)
    assert.deepEqual(w.sent, ['webrtc-offer offer 1'])
    w.page.connects = true
    w.open()
    assert.equal((await dial).state, 'connected')
  })

  it('a page that answered and was reloaded gets a fresh offer', async () => {
    const w = setup()
    w.page = { name: 'A', connects: false }
    const dial = w.dial('far')
    await turns()
    w.register({ name: 'B', connects: true })
    await later(REPEAT_DELAY_MS)
    assert.equal((await dial).state, 'connected')
    assert.deepEqual(w.sent, ['webrtc-offer offer 1', 'webrtc-offer offer 1', 'webrtc-offer offer 2'])
  })

  it('a page that answered, was reloaded and dials itself at once gets an answer, and no copy of our offer', async () => {
    const w = setup('aaa') // below 'far'
    w.page = { name: 'A', connects: false }
    const dial = w.dial('far')
    await turns()
    w.page = null // it has its own offer out
    w.register(null)
    w.offerFrom()
    await later(5000)
    assert.equal((await dial).state, 'connected')
    assert.deepEqual(w.sent, ['webrtc-offer offer 1', 'webrtc-answer to theirs'])
  })

  it('no copy goes to a page that answers in the meantime: it had the offer', async () => {
    const w = setup()
    const dial = w.dial('far')
    await turns()
    w.absent()
    w.register(null)
    w.answer('offer 1', w.page = { name: 'A', connects: false })
    await later(5000)
    assert.deepEqual(w.sent, ['webrtc-offer offer 1'])
    w.page.connects = true
    w.open()
    assert.equal((await dial).state, 'connected')
  })

  it('a page that only lost its connection to the server gives the same answer, and nothing changes', async () => {
    const w = setup()
    w.page = { name: 'A', connects: false }
    const dial = w.dial('far')
    await turns()
    w.register(null)
    await later(REPEAT_DELAY_MS)
    assert.deepEqual(w.sent, ['webrtc-offer offer 1', 'webrtc-offer offer 1'])
    w.page.connects = true
    w.open()
    assert.equal((await dial).state, 'connected')
  })

  it('when each side gave way to the offer of the other, this one makes a fresh one', async () => {
    const w = setup()
    w.page = { name: 'A', connects: false }
    const dial = w.dial('far')
    await turns()
    w.offerFrom() // it has our answer, so this side gives way; but it gave way to a copy of our offer, and answers that anew
    await turns()
    w.answer('offer 1', w.page = { name: 'A again', connects: true })
    await turns()
    assert.equal((await dial).state, 'connected')
    assert.deepEqual(w.sent, ['webrtc-offer offer 1', 'webrtc-answer to theirs', 'webrtc-offer offer 2'])
  })

  it('an offer that won and is not answered goes out again; a fresh one, if the dial has replaced its first already', async () => {
    const slow = setup('a') // the lower id, so its offer wins
    slow.dial('far').catch(() => {})
    await turns()
    slow.offerFrom()
    await later(GLARE_RESEND_MS)
    assert.deepEqual(slow.sent, ['webrtc-offer offer 1', 'webrtc-offer offer 1'])

    const reloaded = setup('a')
    reloaded.dial('far').catch(() => {})
    await turns()
    reloaded.absent()
    reloaded.register(null)
    await later(REPEAT_DELAY_MS)
    reloaded.offerFrom()
    await later(6500)
    assert.equal(reloaded.sent.length, 2, 'the fresh offer may still wait at a page that is busy')
    await later(500)
    assert.deepEqual(reloaded.sent, ['webrtc-offer offer 1', 'webrtc-offer offer 2', 'webrtc-offer offer 3'])
  })

  it('a dial that begins while an offer of the page is being answered comes back with that connection', async () => {
    const w = setup()
    w.offerFrom()
    w.offerFrom()
    assert.equal((await w.dial('far')).state, 'connected')
    assert.deepEqual(w.sent, ['webrtc-answer to theirs'], 'one answer, and no offer')
  })

  describe('a dial that begins when an offer of the page is answered, and the connection is not open yet (#703)', () => {
    const answered = async () => {
      const w = setup()
      w.page = { name: 'A', connects: false }
      w.offerFrom()
      await turns()
      const dial = w.dial('far')
      dial.catch(() => {})
      await turns()
      assert.deepEqual(w.sent, ['webrtc-answer to theirs'], 'no offer of its own')
      return { w, dial }
    }

    it('waits for that connection, sends the answer again after a while, and makes an offer after 5 s', async () => {
      const { w } = await answered()
      await later(GLARE_RESEND_MS)
      assert.deepEqual(w.sent, ['webrtc-answer to theirs', 'webrtc-answer to theirs'])
      await later(3000)
      assert.equal(w.sent.length, 2)
      await later(500)
      assert.deepEqual(w.sent.slice(2), ['webrtc-offer offer 1'])
    })

    it('comes back with it when it opens, and sends nothing more', async () => {
      const { w, dial } = await answered()
      w.connect()
      assert.equal((await dial).state, 'connected')
      await later(10_000)
      assert.equal(w.sent.length, 1)
    })

    it('waits twice as long when the channel is there, and only the proof of the peer is missing', async () => {
      const { w } = await answered()
      w.conn.channels = ['control']
      await later(9500)
      assert.equal(w.sent.length, 1)
      await later(500)
      assert.deepEqual(w.sent.slice(1), ['webrtc-offer offer 1'])
    })

    it('sends the answer again soon when the page registers, and makes an offer if that does not help', async () => {
      const { w } = await answered()
      w.absent()
      await later(2000)
      assert.equal(w.sent.length, 1, 'not to a page that is gone')
      w.register()
      await later(REPEAT_DELAY_MS)
      assert.deepEqual(w.sent, ['webrtc-answer to theirs', 'webrtc-answer to theirs'])
      await later(GLARE_RESEND_MS)
      assert.deepEqual(w.sent.slice(2), ['webrtc-offer offer 1'])
    })

    it('does not send the old answer to a page that registers and offers anew', async () => {
      const { w } = await answered()
      w.register()
      w.offerFrom('theirs, reloaded')
      await later(GLARE_RESEND_MS)
      assert.deepEqual(w.sent, ['webrtc-answer to theirs', 'webrtc-answer to theirs, reloaded'])
    })

    it('makes its offer at once when the answer could not be sent', async () => {
      const w = setup()
      w.page = { name: 'A', connects: false }
      w.transport.refusal = { message: 'down' }
      w.offerFrom()
      await turns()
      w.transport.refusal = null
      w.dial('far').catch(() => {})
      await turns()
      assert.deepEqual(w.sent, ['webrtc-offer offer 1'])
    })
  })

  it('and makes its own offer if that one is refused', async () => {
    const w = setup()
    w.page = { name: 'A', connects: true }
    w.offerFrom('refused')
    assert.equal((await w.dial('far')).state, 'connected')
    assert.deepEqual(w.sent, ['webrtc-offer offer 1'])
  })

  it('a handshake that is only slow is left alone', async () => {
    const w = setup()
    w.page = { name: 'A', connects: false }
    const dial = w.dial('far')
    await later(12_000)
    assert.deepEqual(w.sent, ['webrtc-offer offer 1'])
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
      await later(9000)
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
    await later(OFFER_RETRY_MS)
    await dial
  })

  it('goes on while the transport still tries, and says why if it fails', async () => {
    const w = setup()
    w.page = { name: 'A', connects: true }
    w.transport.refusal = refused(false)
    const dial = w.dial('far')
    await turns()
    w.candidate('candidate 1')
    await later(OFFER_RETRY_MS + 500)
    w.transport.refusal = null
    await later(OFFER_RETRY_MS)
    assert.equal((await dial).state, 'connected')
    assert.deepEqual(w.sent, ['webrtc-offer offer 1', 'webrtc-ice candidate 1'])

    const v = setup()
    v.transport.refusal = refused(false)
    const failed = assert.rejects(v.dial('far'), /timed out waiting for an answer \(the server refused the registration: podId already registered\)/)
    await later(15_000)
    await failed
  })
})

describe('two calls for the same peer (#697)', { timeout: 10_000 }, () => {
  const settled = (promise) => { const s = { is: 'waiting' }; promise.then((v) => { s.is = 'connected'; s.value = v }, (e) => { s.is = e.message }); return s }

  it('the second joins the dial under way, and both get the same transport', async () => {
    const w = setup()
    w.page = { name: 'A', connects: false }
    const calls = [w.dial('far')]
    calls.push(w.dial('far')) // before the offer
    await turns()
    calls.push(w.dial('far')) // after the answer
    w.page.connects = true
    w.open()
    const [first, ...others] = await Promise.all(calls)
    for (const other of others) assert.equal(other, first)
    assert.deepEqual(w.sent, ['webrtc-offer offer 1'])
  })

  it('the one with less time fails alone, whichever came first, and the dial goes on for the other', async () => {
    for (const limits of [[{ answerTimeoutMs: 3000 }, undefined], [undefined, { answerTimeoutMs: 3000 }]]) {
      const w = setup()
      const calls = limits.map((auth) => settled(w.dial('far', auth)))
      const [short, long] = limits[0] ? calls : [...calls].reverse()
      await later(3000)
      assert.match(short.is, /timed out waiting for an answer$/)
      assert.equal(long.is, 'waiting')
      w.answer('offer 1', w.page = { name: 'A', connects: true })
      await turns()
      assert.equal(long.is, 'connected')
    }
  })

  it('the time for the channel is each call\'s own too', async () => {
    const w = setup()
    w.page = { name: 'A', connects: false }
    const long = settled(w.dial('far'))
    await later(1000)
    const short = settled(w.dial('far', { openTimeoutMs: 2000 }))
    await later(2500)
    assert.match(short.is, /did not open in time$/)
    assert.equal(long.is, 'waiting')
    w.page.connects = true
    w.open()
    await turns()
    assert.equal(long.is, 'connected')
  })

  it('the dial ends with the last call, and the next call begins anew', async () => {
    const w = setup()
    const calls = [settled(w.dial('far', { answerTimeoutMs: 2000 })), settled(w.dial('far', { answerTimeoutMs: 3000 }))]
    await later(3000)
    for (const call of calls) assert.match(call.is, /timed out waiting for an answer$/)
    await later(5000)
    assert.equal(w.offers, 1)
    w.page = { name: 'A', connects: true }
    assert.equal((await w.dial('far')).state, 'connected')
    assert.equal(w.offers, 2)
  })

  it('a second call when the peer is back makes a fresh offer, also where no server says that it is', async () => {
    const w = setup()
    const first = settled(w.dial('far'))
    await later(4000)
    w.page = { name: 'A', connects: true }
    const second = settled(w.dial('far'))
    await later(500)
    assert.deepEqual([first.is, second.is], ['connected', 'connected'])
    assert.deepEqual(w.sent, ['webrtc-offer offer 1', 'webrtc-offer offer 2'])
  })
})
