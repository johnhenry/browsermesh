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
  const w = { page: null, sent: [], added: [], offers: 0, transport: null }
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
    async addIceCandidate(candidate) { w.added.push(candidate) },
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
  w.offerFrom = (sdp = 'theirs', marks = {}) => receive({ type: 'webrtc-offer', from: 'far', to: me, payload: { type: 'offer', sdp, glare: 1, ...marks } })
  w.reply = (offer, asks, goesOn) => receive({ type: 'webrtc-ice', from: 'far', to: me, payload: { candidate: '', offer, asks, goesOn } })
  w.ask = (answers, asks) => receive({ type: 'webrtc-answer', from: 'far', to: me, payload: { type: 'answer', sdp: 'an answer that is used', answers, asks } })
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
      if (m.type === 'webrtc-ice') { w.sent.push(`${m.type} ${m.payload?.offer ? `${m.payload.offer} (${m.payload.asks}) goes on: ${m.payload.goesOn}` : m.payload}`); return true }
      if (m.payload.asks) w.sent.push(`asks ${m.payload.asks}`)
      w.sent.push(`${m.type} ${m.payload.sdp.replace(/\r\n.*/s, '')}`)
      if (m.type === 'webrtc-offer') w.lastOffer = m.payload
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
    const THEIRS = 'theirs\r\na=ice-ufrag:T1'
    /** `far` has offered, this side has answered, and then dials: its offer ends the connection of the first one. */
    const crossed = async (glare = 2) => {
      const w = setup()
      w.page = { name: 'A', connects: false }
      w.offerFrom(THEIRS, { glare })
      await turns()
      const page = w.page
      w.page = null // our offer is lost
      const dial = w.dial('far')
      dial.catch(() => {})
      await turns()
      assert.deepEqual(w.sent.splice(0), ['webrtc-answer to theirs', 'webrtc-offer offer 1'], 'it does not wait')
      return { w, dial, page }
    }

    it('makes its offer at once, and says in it which offer it had answered', async () => {
      const { w } = await crossed()
      assert.equal(w.lastOffer.answered, 'T1')
      assert.equal(w.lastOffer.glare, 3)
    })

    it('says nothing of the kind when there was no such offer, or its connection is open', async () => {
      for (const before of [false, true]) {
        const w = setup()
        if (before) { w.offerFrom(THEIRS); await turns(); assert.equal(w.conn.isOpen, true); w.conn.isOpen = false }
        w.page = { name: 'A', connects: true }
        w.dial('far').catch(() => {})
        await turns()
        assert.equal('answered' in w.lastOffer, false)
      }
    })

    it('does not take the answered offer a second time, and sends its own again: the page did not have it', async () => {
      const { w } = await crossed()
      w.offerFrom(THEIRS, { glare: 2 })
      await later(GLARE_RESEND_MS)
      assert.deepEqual(w.sent, ['webrtc-offer offer 1'])
    })

    it('takes it from a page that does not know `answered`, and a new offer from any page', async () => {
      const old = await crossed(1)
      old.w.offerFrom(THEIRS, { glare: 1 })
      await turns()
      assert.deepEqual(old.w.sent, ['webrtc-answer to theirs'])
      const { w } = await crossed()
      w.offerFrom('theirs, reloaded\r\na=ice-ufrag:T2', { glare: 2 })
      await turns()
      assert.deepEqual(w.sent, ['webrtc-answer to theirs, reloaded'])
    })

    it('the page whose offer that was gives way, also where its own offer wins otherwise', async () => {
      for (const [answered, sent] of [['M1', ['webrtc-answer to theirs']], ['another', []], [undefined, []]]) {
        const w = setup('aaa') // below 'far'
        w.conn.createOffer = async () => ({ type: 'offer', sdp: 'offer 1\r\na=ice-ufrag:M1' })
        w.dial('far').catch(() => {})
        await turns()
        w.sent.length = 0
        w.page = { name: 'A', connects: false }
        w.offerFrom(THEIRS, { glare: 2, answered })
        await turns()
        assert.deepEqual(w.sent, sent, String(answered))
      }
    })
  })

  describe('an answer whose peer registers again before the connection is open (#703)', () => {
    const answered = async (glare, says = { answers: 'T1' }) => {
      const w = setup()
      w.page = { name: 'A', connects: false }
      const { handleOffer } = w.conn
      w.conn.handleOffer = async (offer) => { w.candidate('candidate 1'); return { ...await handleOffer(offer), ...says } }
      w.dial('far').catch(() => {}) // so that the candidates are watched
      await turns()
      w.offerFrom('theirs', { glare })
      await turns()
      w.sent.length = 0
      w.register(null, 'another')
      return w
    }

    it('is sent again, with the candidates', async () => {
      const w = await answered(2)
      assert.deepEqual(w.sent, [])
      w.register()
      assert.deepEqual(w.sent, ['webrtc-answer to theirs', 'webrtc-ice candidate 1'])
    })

    it('is not sent again once the connection is open, nor to a page that may take it for the answer to another offer', async () => {
      const open = await answered(2)
      open.connect()
      await turns()
      const old = await answered(1)
      const unmarked = await answered(2, {}) // browsermesh-transport before 0.16.3: no page can tell which offer it is for
      for (const w of [open, old, unmarked]) {
        w.sent.length = 0
        w.register()
        assert.deepEqual(w.sent.filter((m) => m.startsWith('webrtc-answer')), [])
      }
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

  describe('when the dial gave way to an offer of the peer, and its connection takes long (#706)', () => {
    const OFFER = 'theirs\r\na=ice-ufrag:T1'
    /** A dial that gave way 500 ms ago. */
    const gaveWay = async (glare = 3) => {
      const w = setup()
      w.page = { name: 'A', connects: false }
      const { handleOffer } = w.conn
      w.conn.handleOffer = async (offer) => ({ ...await handleOffer(offer), answers: 'T1' })
      w.offerFrom(OFFER, { glare })
      const first = settled(w.dial('far'))
      await later(500)
      assert.deepEqual(w.sent.splice(0), ['webrtc-answer to theirs'])
      return { w, first }
    }
    const asks = (n) => [`asks ${n}`, 'webrtc-answer to theirs']

    /** Runs for `ms`, and the peer says to each question that it still makes the connection. */
    const goesOn = async (w, ms) => {
      for (let t = 0; t < ms; t += 500) {
        await later(500)
        const last = w.sent.findLast((s) => s.startsWith('asks '))
        if (last) w.reply('T1', Number(last.slice(5)), true)
      }
    }
    const questions = (w) => w.sent.filter((s) => s.startsWith('asks ')).length

    it('the dial asks the peer now and then, and leaves the connection alone while that goes on', async () => {
      const { w, first } = await gaveWay()
      await later(500)
      assert.deepEqual(w.sent, [])
      await goesOn(w, 500)
      assert.deepEqual(w.sent, asks(1))
      await goesOn(w, 8000)
      assert.deepEqual(w.sent, [1, 2, 3, 4, 5].flatMap(asks), 'every 2 s')
      assert.deepEqual([w.offers, w.added], [0, []])
      w.connect()
      await turns()
      assert.equal(first.is, 'connected')
      await later(8000)
      assert.equal(questions(w), 5, 'none when it is connected')
    })

    it('a page that only lost the server is asked when it is back, and the connection is left alone (#719)', async () => {
      const { w, first } = await gaveWay()
      w.register()
      await goesOn(w, 500)
      assert.equal(questions(w), 1, 'at once, and not after 1.5 s')
      await goesOn(w, 1000)
      assert.deepEqual([questions(w), w.offers], [1, 0])
      w.connect()
      await turns()
      assert.equal(first.is, 'connected')
    })

    it('a page that is loaded again gets a fresh offer, also if nobody else calls (#719)', async () => {
      for (const when of ['before the first question', 'later', 'and is away at the first question', 'and the server says that it is back']) {
        const { w, first } = await gaveWay()
        if (when === 'later') { await goesOn(w, 1000); await later(2000) }
        else if (when === 'and is away at the first question') await later(1000 + 5000)
        else if (when === 'and the server says that it is back') { w.register(); await later(500) }
        else await later(1000)
        assert.equal(w.offers, 0)
        w.page = { name: 'B', connects: true }
        w.reply('T1', questions(w), false)
        await turns()
        assert.equal(w.offers, 1, when)
        assert.equal(first.is, 'connected', when)
      }
    })

    it('a no to an earlier question counts when a later one is out, a yes does not', async () => {
      const { w, first } = await gaveWay()
      await later(1000)
      w.register()
      await later(500)
      assert.equal(questions(w), 2)
      const second = settled(w.dial('far'))
      w.reply('T1', 1, true)
      await later(3500)
      assert.equal(w.offers, 1, 'the later question has no reply')
      assert.deepEqual([first.is, second.is], ['waiting', 'waiting'])

      const v = await gaveWay()
      await later(1000)
      v.w.register()
      await later(500)
      v.w.page = { name: 'B', connects: true }
      v.w.reply('T1', 1, false)
      await turns()
      assert.deepEqual([v.w.offers, v.first.is], [1, 'connected'])
    })

    it('another call leaves the connection alone if it goes on', async () => {
      const { w, first } = await gaveWay()
      const second = settled(w.dial('far'))
      await goesOn(w, 1000)
      assert.deepEqual(w.sent, asks(1), 'one question for both')
      await goesOn(w, 10_000)
      assert.equal(w.offers, 0, 'the 5 s are no longer a reason for a fresh offer')
      w.connect()
      await turns()
      assert.deepEqual([first.is, second.is], ['connected', 'connected'])
    })

    it('with another call, a page that said so and then does not reply gets the fresh offer after 5 s, as before', async () => {
      const { w, first } = await gaveWay()
      const second = settled(w.dial('far'))
      await goesOn(w, 1000)
      await later(3500)
      assert.equal(w.offers, 0)
      w.page = { name: 'B', connects: true }
      await later(500)
      assert.equal(w.offers, 1)
      assert.deepEqual([first.is, second.is], ['connected', 'connected'])
    })

    it('it asks again if the reply was there before it, and makes a fresh offer at once if the peer knows nothing of the connection', async () => {
      const { w, first } = await gaveWay()
      await later(1000)
      w.reply('T1', 1, true)
      const second = settled(w.dial('far'))
      await later(500)
      assert.deepEqual(w.sent, [...asks(1), ...asks(2)])
      w.page = { name: 'B', connects: true }
      w.reply('another', 2, false)
      w.reply('T1', 1, false)
      await turns()
      assert.equal(w.offers, 0, 'said of another offer, or to another question')
      w.reply('T1', 2, false)
      await turns()
      assert.deepEqual(w.sent.slice(4), ['webrtc-offer offer 1'])
      assert.deepEqual([first.is, second.is], ['connected', 'connected'])
    })

    it('a late call waits for the reply where one comes quickly, and nowhere else', async () => {
      for (const [replyMs, waits] of [[500, 1000], [1500, 2500], [2000, 0], [null, 0]]) {
        const { w } = await gaveWay()
        await later(1000)
        if (replyMs !== null) { await later(replyMs); w.reply('T1', 1, true) }
        await later(6000 - (replyMs ?? 0))
        const before = questions(w)
        assert.equal(w.offers, 0)
        w.dial('far').catch(() => {})
        await turns()
        assert.equal(questions(w) - before, waits ? 1 : 0, `${replyMs}`)
        if (waits) { await later(waits - 500); assert.equal(w.offers, 0) }
        await later(500)
        assert.equal(w.offers, 1, `${replyMs}`)
      }
    })

    it('without a reply there is a fresh offer after 5 s, and a release that cannot reply is not asked', async () => {
      for (const glare of [2, 3]) {
        const { w } = await gaveWay(glare)
        w.dial('far').catch(() => {})
        await later(4000)
        assert.equal(w.offers, 0)
        await later(500)
        assert.equal(w.offers, 1)
        assert.equal(w.sent.includes('asks 1'), glare === 3)
      }
    })
  })

  it('a peer that asks hears whether the dial of the offer goes on (#706)', async () => {
    const w = setup()
    const { createOffer } = w.conn
    w.conn.createOffer = async () => ({ ...await createOffer(), sdp: 'offer 1\r\na=ice-ufrag:M1' })
    w.ask('M1', 1)
    w.dial('far').catch(() => {})
    await turns()
    w.page = { name: 'A', connects: false }
    w.answer('offer 1')
    await turns()
    w.ask('M1', 2)
    w.ask('M0', 3)
    w.ask('M1')
    w.ask('M1', true)
    w.connect()
    await turns()
    w.ask('M1', 4)
    assert.deepEqual(w.sent.filter((m) => m !== 'webrtc-offer offer 1'), ['M1 (1) goes on: false', 'M1 (2) goes on: true', 'M0 (3) goes on: false', 'M1 (4) goes on: true'].map((m) => `webrtc-ice ${m}`))
  })
})
