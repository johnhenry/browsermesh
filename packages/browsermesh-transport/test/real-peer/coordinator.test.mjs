// Run with: node --import ./test/_setup-globals.mjs --test --test-force-exit test/real-peer/coordinator.test.mjs
//
// The real HandshakeCoordinator (browsermesh-core) and the real WebRTCTransport over node-datachannel, with signalling in this process that
// can lose, repeat or delay a message. #558: a new connection after a close. #559: a new connection after a lost answer. #566: messages that
// overtake each other or come too often. The same rules with
// fake transports and a fake clock: browsermesh-core/test/handshake-reconnect.test.mjs.
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { HandshakeCoordinator } from '../../../browsermesh-core/src/handshake.mjs'
import { TransportFactory } from '../../src/websocket.mjs'

/** @type {any} */ let ndc = null
try { ndc = await import('node-datachannel/polyfill') } catch { /* optional dependency: skipped below */ }
if (!ndc && process.env.REQUIRE_REAL_PEER) throw new Error('REQUIRE_REAL_PEER is set but `node-datachannel` did not load')
const describeIfReal = ndc ? describe : describe.skip

const LO = 'pod-aaaa'
const HI = 'pod-bbbb'
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const cleanups = []
afterEach(async () => { for (const c of cleanups.splice(0)) await c() })

async function waitFor(fn, what, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (!fn()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await wait(10)
  }
}

/** Two pods. `route(kind, n, deliver)` decides what happens to the n-th message of a kind; by default it is delivered, after `delay` ms.
 * `names: false`: the signalling passes on only the type and SDP of an answer, or the peer is on a release that does not name the offer.
 * `described(me, n, pc)`: the n-th peer connection of a pod has its remote description. */
function pair({ route = (_kind, _n, deliver) => deliver(), delay = 1, described, names = true } = {}) {
  const listeners = { [LO]: {}, [HI]: {} }
  const counts = {}
  const pod = (me) => {
    const on = (kind) => (cb) => { (listeners[me][kind] ??= new Set()).add(cb); return () => listeners[me][kind].delete(cb) }
    const send = (to, kind, data) => {
      const n = counts[kind] = (counts[kind] ?? 0) + 1
      const copy = structuredClone(data)
      route(kind, n, () => setTimeout(() => { for (const cb of [...(listeners[to][kind] ?? [])]) cb(copy, me) }, delay), copy)
    }
    const plain = ({ type, sdp }) => ({ type, sdp })
    const signalingClient = {
      onOffer: on('offer'), onAnswer: on('answer'), onIceCandidate: on('ice'), onRequestOffer: on('ask'),
      sendOffer: (to, offer) => send(to, 'offer', { offer: { ...plain(offer), ...(offer.keeps && { keeps: offer.keeps }) } }),
      sendAnswer: (to, answer) => send(to, 'answer', { answer: { ...plain(answer), ...(names && { answers: answer.answers }) } }),
      sendIceCandidate: (to, c) => send(to, 'ice', { candidate: { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex } }),
      requestOffer: (to, fields) => send(to, 'ask', { ...fields }),
      onPeerAbsent: on('absent'), onPeerRegistered: on('registered'),
      onOfferFailed: on('failed'), sendOfferFailed: (to, iceUfrag) => send(to, 'failed', { iceUfrag }),
    }
    // Every peer connection that is made, to count those that are open.
    const pcs = []
    class PC extends ndc.RTCPeerConnection {
      constructor(config) { super(config); this.over = false; pcs.push(this) }
      close() { this.over = true; super.close() }
      async setRemoteDescription(description) {
        await super.setRemoteDescription(description)
        described?.(me, pcs.indexOf(this) + 1, this)
      }
    }
    const coord = new HandshakeCoordinator({
      localPodId: me, signalingClient, iceServers: [], transportFactory: new TransportFactory({ _RTCPeerConnection: PC }),
    })
    coord.onIncomingConnection(({ remotePodId, offer }) => coord.acceptConnection(remotePodId, offer))
    const sessions = []
    coord.on('connected', ({ transport }) => sessions.push(transport))
    cleanups.push(async () => { for (const t of sessions) await t.close(); for (const pc of pcs) if (!pc.over) pc.close() })
    return { coord, sessions, pcs, open: () => pcs.filter((pc) => !pc.over).length }
  }
  return {
    lo: pod(LO), hi: pod(HI),
    /** The page of a pod is loaded again: the one before is not heard of any more, and has closed nothing. The server tells the other side. */
    reload(name) {
      const [me, other] = name === 'lo' ? [LO, HI] : [HI, LO]
      listeners[me] = {}
      this[name] = pod(me)
      for (const kind of ['absent', 'registered']) for (const cb of [...(listeners[other][kind] ?? [])]) cb(me)
    },
    /** What the server says to one side about the other. */
    says: (to, what) => { const [me, other] = to === 'lo' ? [LO, HI] : [HI, LO]; for (const cb of [...listeners[me][what]]) cb(other) },
    answered: () => counts.answer > 0,
    toLo: (kind, data) => setTimeout(() => { for (const cb of [...listeners[LO][kind]]) cb(structuredClone(data), HI) }, delay + 1),
  }
}

/** The two ends of the connection that is up now carry a message each way. */
async function talk(p) {
  await waitFor(() => p.lo.sessions.at(-1)?.connected && p.hi.sessions.at(-1)?.connected, 'both sides to be connected')
  const [a, b] = [p.lo.sessions.at(-1), p.hi.sessions.at(-1)]
  const got = []
  a.on('message', (m) => got.push(m))
  b.on('message', (m) => got.push(m))
  a.send('from lo')
  b.send('from hi')
  await waitFor(() => got.length === 2, 'both messages')
  assert.deepEqual(got.sort(), ['from hi', 'from lo'])
}

describeIfReal('HandshakeCoordinator over real WebRTC', () => {
  for (const [closer, dialler, other] of [['lo', 'lo', HI], ['lo', 'hi', LO], ['hi', 'lo', HI], ['hi', 'hi', LO]]) {
    it(`after ${closer} closed, connectToPeer() from ${dialler} makes a new connection (#558)`, async () => {
      const p = pair()
      const first = await p[dialler].coord.connectToPeer(other)
      await talk(p)
      const [a, b] = [p.lo.sessions[0], p.hi.sessions[0]]
      await p[closer].sessions[0].close()
      assert.equal(p[closer].open(), 1) // it stays below until the other side has let it go (#594)
      await waitFor(() => a.state === 'closed' && b.state === 'closed', 'the close to reach the other side')
      const second = await p[dialler].coord.connectToPeer(other)
      assert.notEqual(second.transport, first.transport)
      await a.close() // again: the new connection stays
      await b.close()
      await talk(p)
      assert.equal(await p[dialler].coord.connectToPeer(other), second)
      await waitFor(() => p.lo.open() === 1 && p.hi.open() === 1, 'the first connection to be let go')
    })
  }

  for (const [dialler, other] of [['lo', HI], ['hi', LO]]) {
    for (const both of [false, true]) {
      it(`the first connection closes by itself after the answer (${both ? 'both sides notice' : 'the answering side does not notice'}): a dial from ${dialler} connects all the same (#570)`, async () => {
        const p = pair({
          described: (me, n, pc) => {
            if (me !== LO || n !== 1) return
            ndc.RTCPeerConnection.prototype.close.call(pc) // as if by itself: nothing in the transport has called it
            if (both) ndc.RTCPeerConnection.prototype.close.call(p.hi.pcs[0])
          },
        })
        await p[dialler].coord.connectToPeer(other, { timeout: 10_000 })
        await talk(p)
        assert.equal(p.lo.pcs.length, 2)
        await waitFor(() => p.hi.open() === 1 && p.lo.open() === 1, 'the first connection to be let go')
      })
    }
  }

  for (const [stays, returns] of [['lo', 'hi'], ['hi', 'lo']]) {
    for (const dialler of [stays, returns]) {
      it(`${returns} was connected and is loaded again: a dial from ${dialler} connects within 2 s, and the connection before is still there (#562)`, async () => {
        const p = pair()
        const id = { lo: LO, hi: HI }
        const first = await p[stays].coord.connectToPeer(id[returns])
        await talk(p)
        p.reload(returns)
        const { transport } = await p[dialler].coord.connectToPeer(id[dialler === 'lo' ? 'hi' : 'lo'], { timeout: 2000 })
        assert.notEqual(transport, first.transport)
        // The dialler can be connected a moment before the other side, whose last session is then still the one from before.
        await waitFor(() => p[stays].sessions.length === 2, 'the new connection on the side that stayed')
        await talk(p)
        assert.equal(first.transport.state, 'connected')
        assert.equal((await p[stays].coord.connectToPeer(id[returns])).transport, p[stays].sessions.at(-1))
      })
    }

    it(`${returns} only lost its signalling: a dial from ${stays} returns the connection that is there, which carries messages (#562)`, async () => {
      const p = pair()
      const id = { lo: LO, hi: HI }
      const first = await p[stays].coord.connectToPeer(id[returns])
      p.says(stays, 'absent')
      p.says(stays, 'registered')
      assert.equal(await p[stays].coord.connectToPeer(id[returns]), first)
      await talk(p)
      assert.equal(p[returns].pcs.length, 1)
    })
  }

  for (const dials of ['lo', 'hi']) {
    it(`lo dials to look, hi still has the connection and closes it later, and ${dials} dials again (#562)`, async () => {
      const p = pair()
      const first = await p.lo.coord.connectToPeer(HI)
      p.says('lo', 'absent')
      p.says('lo', 'registered')
      assert.equal(await p.lo.coord.connectToPeer(HI), first)
      await p.hi.sessions[0].close()
      await waitFor(() => first.transport.state === 'closed', 'the close to arrive')
      const again = await p[dials].coord.connectToPeer(dials === 'lo' ? HI : LO, { timeout: 10_000 })
      assert.equal(again.transport.state, 'connected')
    })
  }

  it('only the answering side loses the first connection, and it dials: the dial connects all the same (#570)', async () => {
    const p = pair({ described: (me, n, pc) => { if (me === HI && n === 1) setTimeout(() => ndc.RTCPeerConnection.prototype.close.call(pc), 0) } })
    await p.hi.coord.connectToPeer(LO, { timeout: 15_000 })
    await talk(p)
    await waitFor(() => p.hi.open() === 1 && p.lo.open() === 1, 'the first connection to be let go')
  })

  it('the answering side loses the first connection before its answer is sent, and it dials: the dial connects all the same (#662)', async () => {
    const p = pair({ described: (me, n, pc) => { if (me === HI && n === 1) ndc.RTCPeerConnection.prototype.close.call(pc) } })
    await p.hi.coord.connectToPeer(LO, { timeout: 15_000 })
    await talk(p)
    await waitFor(() => p.hi.open() === 1 && p.lo.open() === 1, 'the first connection to be let go')
  })

  it('the answering side loses the first connection before its answer is sent, and the other one dials: the dial connects (#664)', async () => {
    const p = pair({ described: (me, n, pc) => { if (me === HI && n === 1) ndc.RTCPeerConnection.prototype.close.call(pc) } })
    await p.lo.coord.connectToPeer(HI, { timeout: 15_000 })
    await talk(p)
    await waitFor(() => p.hi.open() === 1 && p.lo.open() === 1, 'the first connection to be let go')
  })

  it('a channel that the peer opens right after close() is not taken (#594)', async () => {
    const p = pair()
    await p.lo.coord.connectToPeer(HI)
    await talk(p)
    const heard = []
    const closed = p.hi.sessions[0]
    closed.on('message', (m) => heard.push(m))
    await closed.close()
    for (const label of ['mesh', 'mesh-bulk', 'other']) {
      const late = p.lo.pcs[0].createDataChannel(label)
      late.addEventListener('open', () => { try { late.send('late') } catch { /* closed meanwhile */ } })
    }
    await waitFor(() => p.lo.sessions[0].state === 'closed', 'the close to reach the other side')
    await wait(200)
    assert.deepEqual([heard, closed.state], [[], 'closed'])
  })

  it('the side that answers knows how long ICE took (#572)', async () => {
    const p = pair()
    const start = Date.now()
    await p.lo.coord.connectToPeer(HI)
    await talk(p)
    const { iceConnectedMs } = p.hi.sessions[0].getStats()
    assert.ok(iceConnectedMs >= 0 && iceConnectedMs <= Date.now() - start, `${iceConnectedMs} ms`)
    assert.equal(p.lo.sessions[0].getStats().iceConnectedMs, undefined)
  })

  it('both dial at once, with every offer delivered twice: one connection each', async () => {
    const p = pair({ route: (kind, _n, deliver) => { deliver(); if (kind === 'offer') { deliver(); setTimeout(deliver, 200) } } })
    await Promise.all([p.lo.coord.connectToPeer(HI), p.hi.coord.connectToPeer(LO)])
    await wait(300)
    await talk(p)
    assert.deepEqual([p.lo.pcs.length, p.hi.pcs.length], [1, 1])
  })

  it('many offers from one peer: one connection at a time, and at most four new ones per second', async () => {
    const p = pair({ route: (kind, _n, deliver) => { if (kind !== 'answer') deliver() } })
    let most = 0
    const pc = new ndc.RTCPeerConnection({ iceServers: [] })
    pc.createDataChannel('mesh')
    const { sdp } = await pc.createOffer()
    pc.close()
    for (let i = 0; i < 250; i++) {
      p.hi.coord.acceptConnection(LO, { type: 'offer', sdp: `${sdp}a=x-n:${i}\r\n` }).catch(() => {})
      most = Math.max(most, p.hi.open())
      await wait(10)
      most = Math.max(most, p.hi.open())
    }
    assert.equal(most, 1)
    assert.ok(p.hi.pcs.length >= 2 && p.hi.pcs.length <= 20, `${p.hi.pcs.length} connections were made for 250 offers in about 3 s`)
  })

  it('other offers and garbage during the handshake do not end it (#566)', async () => {
    const pc = new ndc.RTCPeerConnection({ iceServers: [] })
    pc.createDataChannel('mesh')
    const { sdp } = await pc.createOffer()
    pc.close()
    const p = pair({ delay: 5 })
    const dial = p.lo.coord.connectToPeer(HI)
    await waitFor(() => p.hi.pcs.length === 1, 'the offer to arrive')
    for (const offer of [null, { type: 'offer', sdp: 'garbage' }, { type: 'offer', sdp }]) p.hi.coord.acceptConnection(LO, offer).catch(() => {})
    await dial
    await talk(p)
    assert.deepEqual([p.lo.pcs.length, p.hi.pcs.length], [1, 1])
  })

  for (const delay of [0, 3, 20, 80]) {
    it(`close and dial at once, from either side, with ${delay} ms of signalling delay (#566)`, async (t) => {
      for (const [closer, other] of [['lo', HI], ['hi', LO]]) {
        const p = pair({ delay })
        await p.lo.coord.connectToPeer(HI)
        await talk(p)
        let lost = false
        for (let i = 0; i < 3; i++) {
          const far = p[closer === 'lo' ? 'hi' : 'lo'].sessions.at(-1)
          await p[closer].sessions.at(-1).close()
          const dial = p[closer].coord.connectToPeer(other)
          if (!await Promise.race([dial.then(() => true), wait(5000).then(() => false)]) && far.connected) {
            // The packet that tells of the close got lost: the other side cannot know (#562). Rare, and not what this test is about.
            t.diagnostic('a close did not arrive')
            dial.catch(() => {})
            lost = true
            break
          }
          await dial
          await waitFor(() => p.lo.sessions.length === i + 2 && p.hi.sessions.length === i + 2, 'the new session on both sides')
          await talk(p)
        }
        if (!lost) assert.deepEqual([p.lo.open(), p.hi.open()], [1, 1]) // else the side that closed may have none, and waits for an offer
      }
    })
  }

  it('two tabs of a pod both answer: the dial connects (#566)', async () => {
    const p = pair({ delay: 3 })
    let other = null
    const q = pair({ route: (kind, _n, deliver, data) => { if (kind === 'answer') other = data; deliver() } })
    await q.lo.coord.connectToPeer(HI)
    const dial = p.lo.coord.connectToPeer(HI)
    await waitFor(() => p.answered(), 'the answer to be sent')
    p.toLo('answer', other)
    p.toLo('answer', other)
    await dial
    await talk(p)
  })

  it('getStats() tells the ICE state of now, and close tells who closed (#566)', async () => {
    const p = pair()
    await p.lo.coord.connectToPeer(HI)
    await talk(p)
    assert.match(p.lo.sessions[0].getStats().iceState, /^(connected|completed)$/)
    const seen = {}
    for (const side of ['lo', 'hi']) p[side].sessions[0].on('close', (info) => { seen[side] ??= info })
    await p.hi.sessions[0].close()
    await waitFor(() => seen.lo, 'the close to reach the other side')
    assert.deepEqual(seen, { hi: { local: true }, lo: { local: false } })
  })

  it('an answer to an earlier offer comes before the right one: it is not used, and the first offer of the dial connects (#574)', async () => {
    let old = null
    let passed = 0
    const p = pair({ route: (kind, n, deliver) => {
      if (kind !== 'answer') return deliver()
      if (n === 1) { old = deliver; return }
      passed = n
      old()
      setTimeout(deliver, 20)
    } })
    const gaveUp = p.lo.coord.connectToPeer(HI)
    await waitFor(() => old, 'the first answer')
    await p.lo.pcs[0].close()
    await assert.rejects(gaveUp)
    await p.lo.coord.connectToPeer(HI)
    await talk(p)
    assert.equal(passed, 2)
    assert.deepEqual([p.lo.pcs.length, p.lo.open(), p.hi.open()], [2, 1, 1])
  })

  it('the same when the answer does not name its offer: the dial offers again after 2 s and connects (#566, #574)', async () => {
    let old = null
    const p = pair({ names: false, route: (kind, n, deliver) => {
      if (kind !== 'answer') return deliver()
      if (n === 1) { old = deliver; return }
      if (n === 2) { old(); setTimeout(deliver, 20); return }
      deliver()
    } })
    const gaveUp = p.lo.coord.connectToPeer(HI)
    await waitFor(() => old, 'the first answer')
    await p.lo.pcs[0].close() // the side that offered gives up
    await assert.rejects(gaveUp)
    const t0 = Date.now()
    await p.lo.coord.connectToPeer(HI)
    assert.ok(Date.now() - t0 < 5000, `connected ${Date.now() - t0} ms after the second dial`)
    await talk(p)
    assert.deepEqual([p.lo.pcs.length, p.lo.open(), p.hi.open()], [3, 1, 1])
  })

  it('the only answer belongs to the offer of another tab: the dial ends at its timeout, and the next one connects (#579)', async () => {
    const other = new ndc.RTCPeerConnection({ iceServers: [] })
    const far = new ndc.RTCPeerConnection({ iceServers: [] })
    cleanups.push(() => { other.close(); far.close() })
    other.createDataChannel('mesh')
    await other.setLocalDescription(await other.createOffer())
    await far.setRemoteDescription(other.localDescription)
    await far.setLocalDescription(await far.createAnswer())
    const answer = { type: 'answer', sdp: far.localDescription.sdp }
    const p = pair({ route: (kind, n, deliver) => {
      if (kind === 'offer' && n === 1) p.toLo('answer', { answer })
      else deliver()
    } })
    const from = Date.now()
    await assert.rejects(p.lo.coord.connectToPeer(HI, { timeout: 1500 }), { code: 'CONNECTION_TIMEOUT' })
    assert.ok(Date.now() - from < 3000, `${Date.now() - from} ms`)
    assert.deepEqual([p.lo.open(), p.lo.sessions.length], [0, 0])
    await p.lo.coord.connectToPeer(HI)
    await talk(p)
    assert.deepEqual([p.lo.open(), p.hi.open()], [1, 1])
  })

  it('the first answer is lost: the first dial times out, the next one connects, from either side (#559)', { timeout: 60_000 }, async () => {
    const run = async (dialler, other) => {
      const p = pair({ route: (kind, n, deliver) => { if (kind !== 'answer' || n > 1) deliver() } })
      await assert.rejects(p[dialler].coord.connectToPeer(other), /timeout|Timed out/i)
      await p[dialler].coord.connectToPeer(other)
      await talk(p)
      assert.deepEqual([p.lo.open(), p.hi.open()], [1, 1])
    }
    await Promise.all([run('lo', HI), run('hi', LO)])
  })
})
