// Run with: node --import ./test/_setup-globals.mjs --test test/webrtc-transport-handshake.test.mjs
//
// #543: a WebRTCTransport whose connection fails before its data channel opens says so, and no step of the handshake is lost
// when the other side is faster than the signalling call that made it answer.
import { afterEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { WebRTCTransport } from '../src/websocket.mjs'

class Target {
  l = {}
  addEventListener(e, cb) { (this.l[e] ||= []).push(cb) }
  removeEventListener(e, cb) { this.l[e] = (this.l[e] || []).filter((f) => f !== cb) }
  fire(e, ev = {}) { for (const cb of [...(this.l[e] || [])]) cb(ev) }
}
class Channel extends Target {
  readyState = 'connecting'
  constructor(label) { super(); this.label = label }
  open() { this.readyState = 'open'; this.fire('open') }
  /** As in a browser, the event comes later. */
  close() {
    if (this.readyState === 'closed') return
    this.readyState = 'closed'
    setImmediate(() => this.fire('close'))
  }
}
/** Like a real one, it refuses a candidate that comes before the remote description. */
class PC extends Target {
  connectionState = 'new'
  iceConnectionState = 'new'
  signalingState = 'stable'
  channels = []
  candidates = []
  remote = null
  closed = false
  createDataChannel(label) { const c = new Channel(label); this.channels.push(c); return c }
  async createOffer() { return { type: 'offer', sdp: 'offer' } }
  async createAnswer() { return { type: 'answer', sdp: 'answer' } }
  async setLocalDescription() {}
  async setRemoteDescription(d) { this.remote = d }
  async addIceCandidate(c) {
    if (!this.remote) throw new Error('remote candidate without remote description')
    this.candidates.push(c.candidate)
  }
  become(state) { this.connectionState = state; this.iceConnectionState = state; this.fire('connectionstatechange') }
  close() {
    if (this.closed) return
    this.closed = true
    for (const c of this.channels) c.close()
    this.become('closed')
  }
}

/** Two ends; `on` may replace a signalling call, and gets the usual one, or give the text of the offers (`offerSdp()`). */
function pair(on = {}) {
  const heard = { alice: {}, bob: {} }
  const pcs = {}
  const make = (me, peer) => {
    const send = {
      sendOffer: (offer) => heard[peer].offer?.({ offer }, me),
      sendAnswer: (answer) => heard[peer].answer?.({ answer }, me),
      sendIceCandidate: (candidate) => heard[peer].ice?.({ candidate }, me),
    }
    const signaler = {
      onOffer: (cb) => { heard[me].offer = cb },
      onAnswer: (cb) => { heard[me].answer = cb },
      onIceCandidate: (cb) => { heard[me].ice = cb; return () => { if (heard[me].ice === cb) heard[me].ice = null } },
    }
    for (const [name, usual] of Object.entries(send)) signaler[name] = async (_to, data) => (on[name] ? on[name](data, usual) : usual(data))
    const t = new WebRTCTransport({
      localPodId: me, remotePodId: peer, signaler, config: { iceServers: [] },
      _RTCPeerConnection: class extends PC {
        constructor() { super(); pcs[me] = this }
        async createOffer() { return on.offerSdp ? { type: 'offer', sdp: on.offerSdp() } : super.createOffer() }
      },
    })
    t.events = []
    for (const e of ['open', 'close', 'error']) t.on(e, () => t.events.push(e))
    return t
  }
  const made = { alice: make('alice', 'bob'), bob: make('bob', 'alice'), heard, pcs }
  all.push(made.alice, made.bob)
  return made
}
const all = []
afterEach(async () => { for (const t of all.splice(0)) await t.close() })

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)) }
/** 'pending', 'resolved', or the error. */
async function outcome(promise) {
  let is = 'pending'
  promise.then(() => { is = 'resolved' }, (e) => { is = e })
  await settle()
  return is
}

describe('WebRTCTransport: a connection that fails before the channel opens', () => {
  for (const state of ['failed', 'closed']) {
    it(`connect() rejects when the connection becomes ${state} after the answer`, async () => {
      const { alice, pcs, heard } = pair()
      const connecting = alice.connect()
      connecting.catch(() => {})
      await settle()
      heard.alice.answer({ answer: { type: 'answer', sdp: 'answer' } }, 'bob')
      await settle()
      pcs.alice.become(state)
      const e = await outcome(connecting)
      assert.ok(e instanceof Error, `got ${e}`)
      assert.match(e.message, new RegExp(`${state}.*before the data channel opened`))
      assert.equal(alice.state, 'closed')
      assert.deepEqual(alice.events, ['close'])
      if (state === 'failed') assert.equal(pcs.alice.closed, true)
    })

    it(`connect() rejects when the connection becomes ${state} while it waits for the answer`, async () => {
      const { alice, pcs } = pair()
      const connecting = alice.connect()
      connecting.catch(() => {})
      await settle()
      pcs.alice.become(state)
      assert.ok(await outcome(connecting) instanceof Error)
    })

    it(`handleOffer() rejects when the connection becomes ${state}`, async () => {
      const { bob, pcs } = pair()
      const accepting = bob.handleOffer({ type: 'offer', sdp: 'offer' })
      accepting.catch(() => {})
      await settle()
      pcs.bob.become(state)
      const e = await outcome(accepting)
      assert.ok(e instanceof Error, `got ${e}`)
      assert.equal(bob.state, 'closed')
      assert.deepEqual(bob.events, ['close'])
    })
  }

  it('close() during the handshake rejects both', async () => {
    const { alice, bob } = pair()
    const waiting = [alice.connect(), bob.handleOffer({ type: 'offer', sdp: 'offer' })]
    for (const w of waiting) w.catch(() => {})
    await settle()
    await alice.close()
    await bob.close()
    for (const w of waiting) assert.ok(await outcome(w) instanceof Error)
  })

  it('a channel that opens after that changes nothing', async () => {
    const { alice, pcs, heard } = pair()
    const connecting = alice.connect()
    connecting.catch(() => {})
    await settle()
    heard.alice.answer({ answer: { type: 'answer', sdp: 'answer' } }, 'bob')
    await settle()
    pcs.alice.become('failed')
    pcs.alice.channels[0].open()
    await settle()
    assert.equal(alice.state, 'closed')
    assert.deepEqual(alice.events, ['close'])
  })

  it('a connection that closes after it was open fires close once and rejects nothing', async () => {
    const { alice, pcs, heard } = pair()
    const connecting = alice.connect()
    await settle()
    heard.alice.answer({ answer: { type: 'answer', sdp: 'answer' } }, 'bob')
    await settle()
    pcs.alice.channels[0].open()
    await connecting
    pcs.alice.become('failed')
    await settle()
    assert.deepEqual(alice.events, ['open', 'close'])
  })
})

describe('WebRTCTransport: connect() again', () => {
  const answer = async (heard) => { await settle(); heard.alice.answer({ answer: { type: 'answer', sdp: 'answer' } }, 'bob'); await settle() }
  async function connected() {
    const made = pair()
    const connecting = made.alice.connect()
    await answer(made.heard)
    made.pcs.alice.channels[0].open()
    await connecting
    return made
  }

  it('right after close()', async () => {
    const { alice, pcs, heard } = await connected()
    await alice.close()
    const again = alice.connect()
    again.catch(() => {})
    await answer(heard)
    pcs.alice.channels[0].open()
    assert.equal(await outcome(again), 'resolved')
    assert.equal(alice.connected, true)
    assert.deepEqual(alice.events, ['open', 'close', 'open'])
  })

  for (const [how, end] of [
    ['the connection failed', (pc) => pc.become('failed')],
    ['the peer closed the channel', (pc) => pc.channels[0].close()],
  ]) {
    it(`in the close handler, after ${how}`, async () => {
      const { alice, pcs, heard } = await connected()
      let again = null
      alice.on('close', () => { if (!again) { again = alice.connect(); again.catch(() => {}) } })
      const old = pcs.alice
      end(old)
      await answer(heard)
      assert.notEqual(pcs.alice, old)
      assert.equal(old.closed, true)
      pcs.alice.channels[0].open()
      assert.equal(await outcome(again), 'resolved')
      assert.equal(alice.connected, true)
      assert.equal(pcs.alice.closed, false)
    })
  }

  it('while the first attempt still waits for sendOffer(): the first leaves the second alone', async () => {
    const waiting = []
    const { alice, pcs, heard } = pair({ sendOffer: () => new Promise((resolve) => { waiting.push(resolve) }) })
    const first = alice.connect()
    first.catch(() => {})
    await settle()
    await alice.close()
    const second = alice.connect()
    second.catch(() => {})
    await settle()
    for (const go of waiting) go()
    await answer(heard)
    pcs.alice.channels[0].open()
    assert.ok(await outcome(first) instanceof Error)
    assert.equal(await outcome(second), 'resolved')
  })

  it('while the first attempt still makes its offer: only the second is sent, and on its own connection', async () => {
    const offers = []
    const { alice, pcs, heard } = pair({ sendOffer: async (offer) => { offers.push(offer) } })
    const first = alice.connect()
    first.catch(() => {})
    await alice.close()
    const second = alice.connect()
    second.catch(() => {})
    await answer(heard)
    pcs.alice.channels[0].open()
    assert.ok(await outcome(first) instanceof Error)
    assert.equal(await outcome(second), 'resolved')
    assert.equal(offers.length, 1)
  })
})

describe('WebRTCTransport: a channel that closes before it opened', () => {
  it('rejects connect(), closes the peer connection and stops listening on the signaler', async () => {
    const { alice, pcs, heard } = pair()
    const connecting = alice.connect()
    connecting.catch(() => {})
    await settle()
    pcs.alice.channels[0].close()
    assert.ok(await outcome(connecting) instanceof Error)
    assert.equal(pcs.alice.closed, true)
    assert.equal(heard.alice.ice, null)
    assert.deepEqual(alice.events, ['close'])
  })
})

describe('WebRTCTransport: a handshake step that fails (#552)', () => {
  const offer = { type: 'offer', sdp: 'offer' }
  const answer = { type: 'answer', sdp: 'answer' }
  async function connectsNow({ alice, pcs, heard }) {
    const again = alice.connect()
    again.catch(() => {})
    await settle()
    heard.alice.answer({ answer }, 'bob')
    await settle()
    pcs.alice.channels[0].open()
    assert.equal(await outcome(again), 'resolved')
    assert.equal(alice.connected, true)
  }

  it('sendOffer() throws: connect() rejects with that error, lets go of the connection, and works the next time', async () => {
    let down = true
    const made = pair({ sendOffer: async () => { if (down) throw new Error('signaler is down') } })
    const connecting = made.alice.connect()
    connecting.catch(() => {})
    assert.match((await outcome(connecting)).message, /signaler is down/)
    assert.equal(made.alice.state, 'closed')
    assert.equal(made.pcs.alice.closed, true)
    assert.equal(made.heard.alice.ice, null)
    down = false
    await connectsNow(made)
  })

  it('a second, different answer: the connection has 2 s to open, then the same (#566)', async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const other = { answer: { type: 'answer', sdp: 'other' } }
      const made = pair()
      const dial = async (...rest) => {
        const connecting = made.alice.connect()
        connecting.catch(() => {})
        await settle()
        for (const [data, from] of [[{ answer }, 'bob'], ...rest]) made.heard.alice.answer(data, from)
        await settle()
        return { connecting }
      }
      // Too late to open: it fails 2 s after the second answer, however many follow.
      let { connecting } = await dial([other, 'bob'])
      mock.timers.tick(1000)
      made.heard.alice.answer({ answer: { type: 'answer', sdp: 'third' } }, 'bob')
      mock.timers.tick(999)
      assert.equal(await outcome(connecting), 'pending')
      mock.timers.tick(1)
      assert.match((await outcome(connecting)).message, /two different answers and was given up/)
      assert.equal((await outcome(connecting)).code, 'WEBRTC_TWO_ANSWERS')
      assert.equal(made.pcs.alice.closed, true)
      // Opens in time: it stays.
      ;({ connecting } = await dial([other, 'bob']))
      made.pcs.alice.channels[0].open()
      assert.equal(await outcome(connecting), 'resolved')
      mock.timers.tick(60_000)
      assert.equal(made.alice.connected, true)
      await made.alice.close()
      // None of these is a second, different answer.
      ;({ connecting } = await dial([{ answer }, 'bob'], [{ answer: null }, 'bob'], [other, 'carol']))
      mock.timers.tick(29_000)
      assert.equal(await outcome(connecting), 'pending')
    } finally { mock.timers.reset() }
  })

  it('an answer names its offer, and one that names another offer is not used (#574)', async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const sdpOf = (ufrag) => `v=0\r\na=ice-ufrag:${ufrag}\r\na=ice-pwd:p\r\n`
      let n = 0
      const sent = []
      const made = pair({ offerSdp: () => sdpOf(`offer${++n}`), sendAnswer: (a) => { sent.push(a) } })
      made.bob.handleOffer({ type: 'offer', sdp: sdpOf('before') }).catch(() => {})
      await settle()
      assert.deepEqual(sent, [{ type: 'answer', sdp: 'answer', answers: 'before' }])

      const right = { type: 'answer', sdp: 'right' }
      for (const [name, given, used] of [
        ['the other one first', [sent[0], { ...right, answers: 'offer1' }], 'right'],
        ['the other one last, and again', [{ ...right, answers: 'offer2' }, sent[0], { ...sent[0], sdp: 'third' }], 'right'],
        ['only the other one', [sent[0]], undefined],
        ['the right one does not name its offer', [sent[0], right], 'right'],
        ['what is named is not text', [{ ...right, answers: 7 }], 'right'],
      ]) {
        const connecting = made.alice.connect()
        connecting.catch(() => {})
        await settle()
        assert.equal(made.alice.offeredIceUfrag, `offer${n}`)
        for (const a of given) made.heard.alice.answer({ answer: a }, 'bob')
        await settle()
        assert.equal(made.pcs.alice.remote?.sdp, used, name)
        mock.timers.tick(2500)
        assert.equal(await outcome(connecting), 'pending', name)
        if (used) {
          made.pcs.alice.channels[0].open()
          assert.equal(await outcome(connecting), 'resolved', name)
        }
        await made.alice.close()
      }
    } finally { mock.timers.reset() }
  })

  it('an offer without an ICE user name fragment: the answer goes out as before, and every answer is taken (#574)', async () => {
    const sent = []
    const { alice, bob, heard, pcs } = pair({ sendAnswer: (a) => { sent.push(a) } })
    bob.handleOffer({ type: 'offer', sdp: 'offer' }).catch(() => {})
    alice.connect().catch(() => {})
    await settle()
    assert.deepEqual(sent, [{ type: 'answer', sdp: 'answer' }])
    heard.alice.answer({ answer: { type: 'answer', sdp: 'named', answers: 'x' } }, 'bob')
    await settle()
    assert.equal(pcs.alice.remote.sdp, 'named')
  })

  it('a connection that closes by itself soon after the answer: the error says so (#570)', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    try {
      const dial = async (made, answered = true) => {
        const connecting = made.alice.connect()
        connecting.catch(() => {})
        await settle()
        if (answered) made.heard.alice.answer({ answer }, 'bob')
        await settle()
        return { promise: connecting }
      }
      const codeAfter = async (state, ms, answered) => {
        const made = pair()
        const connecting = await dial(made, answered)
        mock.timers.tick(ms)
        made.pcs.alice.become(state)
        return (await outcome(connecting.promise)).code
      }
      assert.equal(await codeAfter('closed', 0), 'WEBRTC_CLOSED_EARLY')
      assert.equal(await codeAfter('failed', 2999), 'WEBRTC_CLOSED_EARLY')
      assert.equal(await codeAfter('failed', 3000), undefined, 'no route')
      assert.equal(await codeAfter('closed', 0, false), undefined, 'before the answer')

      // It refuses the answer because it has just closed, and has not said so yet.
      for (const [state, code] of [['closed', 'WEBRTC_CLOSED_EARLY'], ['connecting', undefined]]) {
        const made = pair()
        const connecting = await dial(made, false)
        const pc = made.pcs.alice
        pc.setRemoteDescription = async () => { pc.connectionState = state; throw new Error('refused') }
        made.heard.alice.answer({ answer }, 'bob')
        await settle()
        const error = await outcome(connecting.promise)
        assert.match(error.message, /refused/)
        assert.equal(error.code, code)
        assert.equal(made.alice.state, 'closed')
      }

      const made = pair()
      const { promise } = await dial(made)
      await made.alice.close()
      assert.equal((await outcome(promise)).code, undefined, 'closed here')
    } finally { mock.timers.reset() }
  })

  it('the side that answers: the error has the code before its answer is sent, and after that (#664)', async () => {
    for (const afterAnswer of [true, false]) {
      const { bob, pcs } = pair()
      const accepting = bob.handleOffer(offer)
      accepting.catch(() => {})
      if (afterAnswer) await settle()
      pcs.bob.become('closed')
      assert.equal((await outcome(accepting)).code, 'WEBRTC_CLOSED_EARLY')
    }
  })

  it('close tells which side closed (#566)', async () => {
    for (const local of [true, false]) {
      const made = pair()
      const seen = []
      made.alice.on('close', (info) => seen.push(info))
      made.alice.connect().catch(() => {})
      await settle()
      if (local) await made.alice.close()
      else made.pcs.alice.become('failed')
      assert.deepEqual(seen, [{ local }])
    }
  })

  it('an answer that cannot be used: the same', async () => {
    const made = pair()
    const connecting = made.alice.connect()
    connecting.catch(() => {})
    await settle()
    const old = made.pcs.alice
    old.setRemoteDescription = async () => { throw new Error('bad sdp') }
    made.heard.alice.answer({ answer }, 'bob')
    assert.match((await outcome(connecting)).message, /bad sdp/)
    assert.equal(old.closed, true)
    assert.equal(made.heard.alice.ice, null)
    await connectsNow(made)
  })

  it('sendAnswer() throws: handleOffer() rejects, and takes the next offer on a new connection', async () => {
    let down = true
    const { bob, pcs } = pair({ sendAnswer: async () => { if (down) throw new Error('signaler is down') } })
    const accepting = bob.handleOffer(offer)
    accepting.catch(() => {})
    assert.match((await outcome(accepting)).message, /signaler is down/)
    const old = pcs.bob
    assert.equal(old.closed, true)
    down = false
    const again = bob.handleOffer(offer)
    again.catch(() => {})
    await settle()
    assert.notEqual(pcs.bob, old)
    const channel = new Channel('mesh')
    pcs.bob.fire('datachannel', { channel })
    channel.open()
    assert.equal(await outcome(again), 'resolved')
  })

  it('an offer to a transport that is open is refused, and the connection stays', async () => {
    const { bob, pcs } = pair()
    const accepting = bob.handleOffer(offer)
    await settle()
    const channel = new Channel('mesh')
    pcs.bob.fire('datachannel', { channel })
    channel.open()
    await accepting
    const pc = pcs.bob
    await assert.rejects(bob.handleOffer(offer), /already connected/)
    assert.equal(bob.connected, true)
    assert.equal(pcs.bob, pc)
    assert.equal(pc.closed, false)
    assert.deepEqual(bob.events, ['open'])
  })

  it('an offer to a transport that is connecting (glare) is refused, and connect() goes on', async () => {
    const { alice, pcs, heard } = pair()
    const connecting = alice.connect()
    await settle()
    await assert.rejects(alice.handleOffer(offer), /already connecting/)
    heard.alice.answer({ answer }, 'bob')
    await settle()
    pcs.alice.channels[0].open()
    await connecting
    assert.equal(alice.connected, true)
  })
})

describe('WebRTCTransport: a peer that is faster than the signalling call', () => {
  it('the answer is heard when it arrives before sendOffer() returns', async () => {
    const { alice, pcs, heard } = pair({
      sendOffer: async () => { // such as an HTTP request that ends after the peer has answered
        heard.alice.answer?.({ answer: { type: 'answer', sdp: 'answer' } }, 'bob')
        await settle()
      },
    })
    const connecting = alice.connect()
    await settle()
    await settle()
    assert.equal(pcs.alice.remote?.sdp, 'answer')
    pcs.alice.channels[0].open()
    await connecting
  })

  it('the data channel is adopted when it arrives before sendAnswer() returns', async () => {
    const { bob, pcs } = pair({
      sendAnswer: async () => {
        const channel = new Channel('mesh')
        pcs.bob.fire('datachannel', { channel })
        channel.open()
        await settle()
      },
    })
    const accepting = bob.handleOffer({ type: 'offer', sdp: 'offer' })
    accepting.catch(() => {})
    await settle()
    assert.equal(await outcome(accepting), 'resolved')
    assert.equal(bob.connected, true)
    assert.deepEqual(bob.events, ['open'])
  })

  it('the answer and the candidates are used even when the channel opens before sendOffer() returns', async () => {
    const { alice, pcs, heard } = pair({
      sendOffer: async () => {
        heard.alice.ice({ candidate: { candidate: 'c1', sdpMid: '0' } }, 'bob')
        heard.alice.answer({ answer: { type: 'answer', sdp: 'answer' } }, 'bob')
        pcs.alice.channels[0].open()
        await settle()
      },
    })
    await alice.connect()
    assert.equal(pcs.alice.remote?.sdp, 'answer')
    assert.deepEqual(pcs.alice.candidates, ['c1'])
  })

  it('candidates that arrive before the answer are used once it is there, in order', async () => {
    const { alice, pcs, heard } = pair()
    const connecting = alice.connect()
    await settle()
    for (const candidate of ['c1', 'c2']) heard.alice.ice({ candidate: { candidate, sdpMid: '0' } }, 'bob')
    await settle()
    assert.deepEqual(pcs.alice.candidates, [])
    heard.alice.answer({ answer: { type: 'answer', sdp: 'answer' } }, 'bob')
    heard.alice.ice({ candidate: { candidate: 'c3', sdpMid: '0' } }, 'bob')
    await settle()
    assert.deepEqual(pcs.alice.candidates, ['c1', 'c2', 'c3'])
    pcs.alice.channels[0].open()
    await connecting
  })

  it('no more than 256 are held', async () => {
    const { alice, pcs, heard } = pair()
    const connecting = alice.connect()
    await settle()
    for (let i = 0; i < 1000; i++) heard.alice.ice({ candidate: { candidate: `c${i}`, sdpMid: '0' } }, 'bob')
    heard.alice.answer({ answer: { type: 'answer', sdp: 'answer' } }, 'bob')
    await settle()
    assert.equal(pcs.alice.candidates.length, 256)
    pcs.alice.channels[0].open()
    await connecting
  })
})
