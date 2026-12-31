import { readFile } from 'node:fs/promises'
import { test, expect, until, exposeHostCandidates } from './fixtures.mjs'

// Identity binding on a real RTCPeerConnection, in two browser contexts, signalled through the local
// /signaling server. Each side proves possession of its pod key over the DTLS fingerprints of the
// session descriptions it applied (identity-binding.mjs).

/** Two isolated pages, each with a pod identity, registered with the signalling server. */
async function pair(open, origin, { identity, requireSignedDescription = false, older = false, ...more }) {
  const alice = await open(origin, { isolated: true })
  if (older) await useEarlierRelease(alice)
  const bob = await open(origin, { isolated: true })
  await exposeHostCandidates(alice)
  await exposeHostCandidates(bob)
  const ids = identity
    ? { a: await alice.evaluate(() => window.bm.rtcIdentityCreate()), b: await bob.evaluate(() => window.bm.rtcIdentityCreate()) }
    : { a: 'pod-alice', b: 'pod-bob' }
  await alice.evaluate((i) => window.bm.rtcRegister({ ...i.more, local: i.a, remote: i.b, identity: i.identity, requireSignedDescription: i.requireSignedDescription }), { ...ids, identity, requireSignedDescription, more })
  await bob.evaluate((i) => window.bm.rtcRegister({ ...i.more, local: i.b, remote: i.a, identity: i.identity, requireSignedDescription: i.requireSignedDescription }), { ...ids, identity, requireSignedDescription, more })
  return { alice, bob, ids }
}

const status = (page) => page.evaluate(() => window.bm.rtcStatus())

test('identity binding succeeds on a real RTCPeerConnection', async ({ servers, open }) => {
  const { alice, bob } = await pair(open, servers.a, { identity: true })
  await alice.evaluate(() => window.bm.rtcOffer())
  await until(alice, () => window.bm.rtcOpen())
  await until(bob, () => window.bm.rtcOpen())

  // Both sides verified the other's proof over fingerprints read from real browser SDP.
  for (const page of [alice, bob]) {
    expect(await status(page)).toMatchObject({ state: 'connected', bound: true, failure: null, descriptionVerified: true, refusals: [] })
  }
  // The certificate the connection really uses was compared with the one the peer's description named
  // where the browser exposes it (Chromium does, through getStats; a browser that does not says so).
  // It is never a mismatch on an honest connection.
  const certificates = [await status(alice), await status(bob)].map((s) => s.certificate)
  for (const c of certificates) expect(['matched', 'unavailable']).toContain(c)
  if (test.info().project.name === 'chromium') expect(certificates).toEqual(['matched', 'matched'])
  // And traffic flows once bound, in both directions.
  await alice.evaluate(() => window.bm.rtcSend({ hello: 'bob' }))
  await bob.evaluate(() => window.bm.rtcSend({ hello: 'alice' }))
  await until(bob, () => window.bm.rtc.inbox.length === 1)
  await until(alice, () => window.bm.rtc.inbox.length === 1)
  expect(await bob.evaluate(() => window.bm.rtc.inbox)).toEqual([{ hello: 'bob' }])
})

test('a bound connection stays bound and usable through an ICE-restart renegotiation', async ({ servers, open }) => {
  const { alice, bob } = await pair(open, servers.a, { identity: true })
  await alice.evaluate(() => window.bm.rtcOffer())
  await until(alice, () => window.bm.rtcOpen())
  await until(bob, () => window.bm.rtcOpen())
  expect(await alice.evaluate(() => window.bm.rtc.answered)).toBe(1)

  await alice.evaluate(() => window.bm.rtcRenegotiate())
  await until(alice, () => window.bm.rtc.answered === 2)
  // The restart offer and its answer were signed and verified before they were applied, too.
  for (const page of [alice, bob]) expect(await status(page)).toMatchObject({ state: 'connected', bound: true, failure: null, descriptionVerified: true, refusals: [] })
  await bob.evaluate(() => window.bm.rtcSend({ after: 'restart' }))
  await until(alice, () => window.bm.rtc.inbox.length === 1)
  expect(await alice.evaluate(() => window.bm.rtc.inbox)).toEqual([{ after: 'restart' }])
})

test('a peer that sends no proof is closed after the binding timeout, with the reason', async ({ servers, open }) => {
  // bob runs without identity (what a transport older than 0.6.0 does); alice requires a proof, with a short timeout.
  const alice = await open(servers.a, { isolated: true })
  const bob = await open(servers.a, { isolated: true })
  await exposeHostCandidates(alice)
  await exposeHostCandidates(bob)
  const aliceId = await alice.evaluate(() => window.bm.rtcIdentityCreate())
  await alice.evaluate((i) => window.bm.rtcRegister({ local: i.a, remote: 'pod-bob', identity: true, bindingTimeoutMs: 700 }), { a: aliceId })
  await bob.evaluate((i) => window.bm.rtcRegister({ local: 'pod-bob', remote: i.a, identity: false }), { a: aliceId })
  await alice.evaluate(() => window.bm.rtcOffer())
  await until(alice, () => window.bm.rtc.conn.state === 'closed')
  expect(await status(alice)).toMatchObject({ state: 'closed', bound: false, failure: 'timeout' })
  // Nothing the unproven peer sent reached the application.
  expect(await alice.evaluate(() => window.bm.rtc.inbox)).toEqual([])
})

/**
 * A signalling server that swaps the session descriptions: the test double reroutes every
 * offer/answer/ICE frame to an attacker page, which answers alice as bob and offers to bob as alice
 * with two RTCPeerConnections of its own, relaying whatever crosses the data channel (the proofs
 * included). Without binding the connection comes up through the attacker and nobody notices.
 */
async function withAttacker({ servers, open }, identity, body, extra = {}) {
  const attacker = await open(servers.a, { isolated: true })
  await exposeHostCandidates(attacker)
  await attacker.evaluate(() => window.bm.mitmStart('__mitm__'))
  servers.a.hub.intercept = '__mitm__'
  try {
    return await body(attacker, await pair(open, servers.a, { identity, ...extra }))
  } finally {
    servers.a.hub.intercept = null
  }
}

test('control: without identity binding, descriptions swapped by the signalling server go unnoticed', async ({ servers, open }) => {
  await withAttacker({ servers, open }, false, async (attacker, { alice, bob }) => {
    await alice.evaluate(() => window.bm.rtcOffer())
    await until(alice, () => window.bm.rtcOpen())
    await until(bob, () => window.bm.rtcOpen())
    await alice.evaluate(() => window.bm.rtcSend({ secret: 'for bob only' }))
    await until(bob, () => window.bm.rtc.inbox.length === 1)
    // The attacker sat in the middle and saw it.
    expect(await attacker.evaluate(() => window.bm.mitm.seen)).toContainEqual({ secret: 'for bob only' })
  })
})

test('with identity binding, descriptions swapped by the signalling server are detected and the connection is closed', async ({ servers, open }) => {
  await withAttacker({ servers, open }, true, async (attacker, { alice, bob }) => {
    await alice.evaluate(() => window.bm.rtcOffer())
    await until(alice, () => window.bm.rtc.conn.state === 'closed')
    await until(bob, () => window.bm.rtc.conn.state === 'closed')
    const [a, b] = [await status(alice), await status(bob)]
    // Neither side ever considered the peer verified or delivered anything from it, and at least one
    // side recorded why (the proof did not verify against the descriptions it had applied).
    expect(a.bound).toBe(false)
    expect(b.bound).toBe(false)
    expect([a.failure, b.failure].filter(Boolean).length).toBeGreaterThan(0)
    for (const failure of [a.failure, b.failure].filter(Boolean)) expect(failure).toBe('bad-signature')
    expect(await alice.evaluate(() => window.bm.rtc.inbox)).toEqual([])
    expect(await bob.evaluate(() => window.bm.rtc.inbox)).toEqual([])
  })
})

test('with signed descriptions required, descriptions swapped by the signalling server are refused before they are applied', async ({ servers, open }) => {
  await withAttacker({ servers, open }, true, async (attacker, { alice, bob }) => {
    // Both sides require a signature; the attacker's descriptions have none.
    await alice.evaluate(() => window.bm.rtcOffer())
    await until(alice, () => window.bm.rtc.refusals.length > 0)
    const a = await status(alice)
    expect(a.refusals[0]).toMatch(/answer .*unsigned/)
    expect(a).toMatchObject({ bound: false, descriptionFailure: 'unsigned' })
    expect(await alice.evaluate(() => window.bm.rtc.inbox)).toEqual([])
    expect(await bob.evaluate(() => window.bm.rtc.inbox)).toEqual([])
  }, { requireSignedDescription: true })
})

// What was proven, was proven of one connection: a description that is not of that connection does not inherit it.
test('the ICE candidates of a renegotiation may arrive before its descriptions', async ({ servers, open }) => {
  const { alice, bob } = await pair(open, servers.a, { identity: true })
  await alice.evaluate(() => window.bm.rtcOffer())
  await until(alice, () => window.bm.rtcOpen())
  await until(bob, () => window.bm.rtcOpen())
  // From here on, a description leaves when the candidates that go with it have left.
  for (const page of [alice, bob]) {
    await page.evaluate(() => {
      const { ws } = window.bm.rtc
      const send = ws.send.bind(ws)
      ws.send = (text) => { if (JSON.parse(text).envelope?.description) setTimeout(send, 200, text); else send(text) }
      window.bm.rtc.candidatesRefused = 0
    })
  }
  for (const [n, from] of [alice, bob, alice].entries()) {
    const answered = await from.evaluate(() => window.bm.rtc.answered)
    await from.evaluate(() => window.bm.rtcRenegotiate())
    await until(from, (x) => window.bm.rtc.answered > x, answered)
    for (const [page, other] of [[alice, bob], [bob, alice]]) {
      await page.evaluate((x) => window.bm.rtcSend({ n: x }), n)
      await until(other, (x) => window.bm.rtc.inbox.some((m) => m.n === x), n)
    }
  }
  for (const page of [alice, bob]) {
    expect(await status(page)).toMatchObject({ state: 'connected', bound: true, refusals: [] })
    // Firefox refuses a candidate of which it does not have the description yet.
    expect(await page.evaluate(() => window.bm.rtc.candidatesRefused)).toBe(0)
  }
})

/** This page gets the transport as it was published before `glare` existed (a devDependency of the repository). */
async function useEarlierRelease(page) {
  await page.route('**/pkg/browsermesh-transport/**', async (route) => {
    const file = new URL(route.request().url()).pathname.replace('/pkg/browsermesh-transport/', '')
    await route.fulfill({
      body: await readFile(new URL(`../../node_modules/browsermesh-transport-0.16.1/${file}`, import.meta.url)),
      headers: { 'content-type': 'text/javascript', 'cross-origin-resource-policy': 'same-origin' },
    })
  })
}

for (const older of [false, true]) {
  for (const { how, delayMs, againMs = 0, rounds, pauseMs = 0 } of [
    // What one sends is under way for long enough that both have made their offer when the other one's comes.
    { how: 'at the same moment', delayMs: 300, rounds: 4 },
    // An offer comes again while the next ones are under way. (An earlier release takes an old offer for a new one, so not there.)
    { how: 'and every offer is delivered twice', delayMs: 300, rounds: 4, ...(older ? { againMs: 400, pauseMs: 1500 } : { againMs: 1500 }) },
    // Both offers have waited for so long that they may be lost.
    { how: 'and the signalling takes 5.5 s each way', delayMs: 5500, rounds: 1, pauseMs: 6000 },
  ]) {
    test(`both sides restart ICE ${how}${older ? ', one of them with an earlier release' : ''}`, async ({ servers, open }) => {
      test.setTimeout(120_000)
      const { alice, bob } = await pair(open, servers.a, { identity: true, older, againMs })
      await alice.evaluate(() => window.bm.rtcOffer())
      await until(alice, () => window.bm.rtcOpen())
      await until(bob, () => window.bm.rtcOpen())
      for (const page of [alice, bob]) await page.evaluate((ms) => { window.bm.rtc.delayMs = ms }, delayMs)
      const answered = async () => (await Promise.all([alice, bob].map((page) => page.evaluate(() => window.bm.rtc.answered)))).reduce((a, b) => a + b)
      const carries = async (n) => {
        for (const [page, other] of [[alice, bob], [bob, alice]]) {
          await page.evaluate((x) => window.bm.rtcSend({ n: x }), n)
          await until(other, (x) => window.bm.rtc.inbox.some((m) => m.n === x), n)
        }
      }
      for (let round = 1; round <= rounds; round += 1) {
        await Promise.all([alice, bob].map((page) => page.evaluate(() => window.bm.rtcRenegotiate())))
        await expect.poll(answered, { timeout: 30_000 }).toBe(1 + round) // one of the two offers, not both
        await carries(round)
        await alice.evaluate((ms) => new Promise((r) => { setTimeout(r, ms) }), pauseMs)
      }
      // A path that is not checked any more is given up after a while.
      await alice.evaluate(() => new Promise((r) => { setTimeout(r, 8000) }))
      await carries('later')
      expect(await answered()).toBe(1 + rounds)
      if (againMs === 0 && delayMs < 1000) {
        const refusals = (await Promise.all([alice, bob].map((page) => page.evaluate(() => window.bm.rtc.refusals)))).flat()
        expect(refusals.filter((r) => !/^Ignored: both sides/.test(r))).toEqual([])
        expect(refusals).toHaveLength(rounds)
      }
      for (const page of [alice, bob]) expect(await status(page)).toMatchObject({ state: 'connected', bound: true, failure: null })
    })
  }
}

test('either side can open a named channel', async ({ servers, open }) => {
  const { alice, bob } = await pair(open, servers.a, { identity: true })
  await alice.evaluate(() => window.bm.rtcOffer())
  await until(alice, () => window.bm.rtcOpen())
  await until(bob, () => window.bm.rtcOpen())
  for (const [from, to, name] of [[alice, bob, 'of-the-offering-side'], [bob, alice, 'of-the-answering-side']]) {
    await from.evaluate(async (name) => {
      const { conn } = window.bm.rtc
      const channel = conn.openChannel(name)
      if (channel.readyState !== 'open') await new Promise((resolve) => { channel.addEventListener('open', resolve) })
      conn.send({ n: name }, { channel: name })
    }, name)
    await expect.poll(() => to.evaluate(() => window.bm.rtc.inbox.map((m) => m.n))).toContain(name)
    expect(await to.evaluate(() => window.bm.rtc.conn.channels)).toContain(name)
  }
})

for (const without of [[], ['glare']]) {
  test(`the offer of one side overtakes its answer${without.length ? ` (the signalling leaves ${without} out)` : ''}: both can restart afterwards`, async ({ servers, open }) => {
    const { alice, bob } = await pair(open, servers.a, { identity: true, without })
    await alice.evaluate(() => window.bm.rtcOffer())
    await until(alice, () => window.bm.rtcOpen())
    await until(bob, () => window.bm.rtcOpen())
    await bob.evaluate(() => {
      // Only the answer takes long.
      const { conn } = window.bm.rtc
      const answer = conn.handleOffer.bind(conn)
      conn.handleOffer = async (offer) => {
        const description = await answer(offer)
        window.bm.rtc.delayMs = 1500
        setTimeout(() => { window.bm.rtc.delayMs = 0; window.bm.rtcRenegotiate() })
        conn.handleOffer = answer
        return description
      }
    })
    await alice.evaluate(() => window.bm.rtcRenegotiate())
    // The one whose offer was ignored tries again; an offer without an answer is given out again after 5 s.
    for (const page of [bob, alice, bob]) {
      const before = await page.evaluate(() => window.bm.rtc.answered)
      await expect.poll(async () => {
        await page.evaluate(() => window.bm.rtcRenegotiate())
        return page.evaluate(() => window.bm.rtc.answered)
      }, { timeout: 25_000, intervals: [1000] }).toBeGreaterThan(before)
    }
    await alice.evaluate(() => new Promise((r) => { setTimeout(r, 6000) }))
    for (const [page, other] of [[alice, bob], [bob, alice]]) {
      await page.evaluate(() => window.bm.rtcSend({ n: 'later' }))
      await until(other, () => window.bm.rtc.inbox.some((m) => m.n === 'later'))
    }
  })
}

test('reconnect() while an offer of the peer is being answered gives null or an offer, never an error', async ({ servers, open }) => {
  const results = []
  for (let later = 0; later < 10; later += 1) {
    const { alice, bob } = await pair(open, servers.a, { identity: true })
    await alice.evaluate(() => window.bm.rtcOffer())
    await until(alice, () => window.bm.rtcOpen())
    await until(bob, () => window.bm.rtcOpen())
    const offer = await alice.evaluate(() => window.bm.rtc.conn.reconnect({ force: true }))
    results.push(await bob.evaluate(async ({ offer, later }) => {
      const { conn } = window.bm.rtc
      const answered = conn.handleOffer(offer)
      // Turns of the event loop: a timer would wait longer than all of it takes.
      const { port1, port2 } = new MessageChannel()
      for (let i = 0; i < later; i += 1) await new Promise((resolve) => { port1.onmessage = resolve; port2.postMessage(0) })
      const own = await conn.reconnect({ force: true }).then((made) => made?.type ?? null, (err) => `${err.name}: ${err.message}`)
      // With a slow check of its signature, the offer of the peer can come second: then both sides made one, and one of the two is used.
      return { own, answer: await answered.then((made) => made.type, (err) => (err.ignored ? 'ignored' : err.message)) }
    }, { offer, later }))
    await alice.close()
    await bob.close()
  }
  for (const { own, answer } of results) {
    expect([null, 'offer']).toContain(own)
    expect(['null answer', 'offer answer', 'offer ignored']).toContain(`${own} ${answer}`)
  }
  expect(results.map((r) => r.own)).toContain(null)
})

test('the side that answered restarts ICE while its page is busy', async ({ servers, open }) => {
  const { alice, bob } = await pair(open, servers.a, { identity: true })
  await bob.evaluate(() => window.bm.rtcWatch())
  await alice.evaluate(() => window.bm.rtcOffer())
  await until(alice, () => window.bm.rtcOpen())
  await until(bob, () => window.bm.rtcOpen())
  for (let round = 1; round <= 3; round += 1) {
    const restarted = await bob.evaluate(async () => {
      const { rtc, rtcMade } = window.bm
      const pc = rtcMade.at(-1)
      const generation = () => /a=ice-ufrag:(\S+)/.exec(pc.localDescription.sdp)[1]
      const before = generation()
      const made = rtc.conn.reconnect({ force: true })
      await null
      const end = performance.now() + 450
      while (performance.now() < end) { /* busy */ }
      const offer = await made
      const restarted = generation() !== before && offer.sdp.includes(`a=ice-ufrag:${generation()}`)
      rtc.signal({ kind: 'offer', description: offer, renegotiation: true })
      return restarted
    })
    expect(restarted).toBe(true)
    await until(bob, (n) => window.bm.rtc.answered === n, round)
  }
  await alice.evaluate(() => new Promise((r) => { setTimeout(r, 7000) }))
  for (const [page, other] of [[alice, bob], [bob, alice]]) {
    await page.evaluate(() => window.bm.rtcSend({ n: 'later' }))
    await until(other, () => window.bm.rtc.inbox.some((m) => m.n === 'later'))
  }
})

for (const unsigned of [false, true]) {
  const who = unsigned ? 'descriptions without a signature (an older peer)' : 'signed descriptions'
  const bound = async ({ servers, open }) => {
    const p = await pair(open, servers.a, { identity: true, unsigned, keep: true })
    await p.alice.evaluate(() => { window.bm.rtcWatch(); return window.bm.rtcOffer() })
    await until(p.alice, () => window.bm.rtcOpen())
    await until(p.bob, () => window.bm.rtcOpen())
    return p
  }
  const carries = async ({ alice, bob }, n) => {
    await alice.evaluate((x) => window.bm.rtcSend({ alice: x }), n)
    await bob.evaluate((x) => window.bm.rtcSend({ bob: x }), n)
    await until(bob, (x) => window.bm.rtc.inbox.some((m) => m.alice === x), n)
    await until(alice, (x) => window.bm.rtc.inbox.some((m) => m.bob === x), n)
  }

  test(`${who}: a renegotiation offer with another certificate is refused, and the bound connection goes on`, async ({ servers, open }) => {
    const p = await bound({ servers, open })
    const other = await open(servers.a, { isolated: true })
    await exposeHostCandidates(other)
    const offer = await other.evaluate(() => window.bm.otherOffer())
    const taken = await p.bob.evaluate((o) => window.bm.rtcTake({ ...o, renegotiation: true }), offer)
    if (taken.answer) {
      // Not refused: see how far it gets.
      await other.evaluate((a) => window.bm.otherAnswered(a), { answer: taken.answer, candidates: await p.bob.evaluate(() => window.bm.rtc.candidates) })
      await other.evaluate(() => new Promise((r) => { setTimeout(r, 3000) }))
      await other.evaluate(() => { try { window.bm.other.channel.send('"other"') } catch { /* not open */ } })
      await other.evaluate(() => new Promise((r) => { setTimeout(r, 300) }))
    }
    expect({ taken, ...await status(p.bob), inbox: await p.bob.evaluate(() => window.bm.rtc.inbox) })
      .toMatchObject({ taken: { refused: expect.stringMatching(unsigned ? /other-certificate/ : /unsigned/) }, state: 'connected', bound: true, inbox: [] })
    await carries(p, 1)
  })

  test(`${who}: ICE restarts from both sides, a new track, and a peer that starts over`, async ({ servers, open }) => {
    const p = await bound({ servers, open })
    const { alice, bob } = p
    await carries(p, 1)
    let answered = 1
    for (const [from, before] of [[alice], [bob], [alice, () => { window.bm.rtcMade.at(-1).addTransceiver('audio') }], [bob]]) {
      if (before) await from.evaluate(before)
      const n = await from.evaluate(() => window.bm.rtc.answered)
      await from.evaluate(() => window.bm.rtcRenegotiate())
      await until(from, (x) => window.bm.rtc.answered > x, n)
      for (const page of [alice, bob]) expect(await status(page)).toMatchObject({ state: 'connected', bound: true, refusals: [] })
      await carries(p, ++answered)
    }
    // The same pod with a new RTCPeerConnection, and so a new certificate: a page that was loaded again.
    await alice.evaluate(() => window.bm.rtcOffer())
    await until(alice, () => window.bm.rtcOpen())
    await until(bob, () => window.bm.rtcOpen())
    for (const page of [alice, bob]) expect(await status(page)).toMatchObject({ state: 'connected', bound: true, failure: null, refusals: [] })
    await carries(p, 99)
  })
}

test('a check of the proof that is still running says nothing about the connection that took over meanwhile', async ({ servers, open }) => {
  const { alice, bob } = await pair(open, servers.a, { identity: true, unsigned: true, keep: true })
  const other = await open(servers.a, { isolated: true })
  await exposeHostCandidates(other)
  const offer = await other.evaluate(() => window.bm.otherOffer())
  // bob's check of a signature waits until it is let go.
  await bob.evaluate(() => {
    const { verify } = SubtleCrypto.prototype
    window.checks = 0
    window.letGo = null
    const gate = new Promise((resolve) => { window.letGo = resolve })
    SubtleCrypto.prototype.verify = async function (...args) { window.checks++; await gate; return verify.apply(this, args) }
  })
  await alice.evaluate(() => window.bm.rtcOffer())
  await until(bob, () => window.checks > 0)
  const taken = await bob.evaluate((o) => { window.bm.rtc.candidates = []; return window.bm.rtcTake(o) }, offer)
  await other.evaluate((a) => window.bm.otherAnswered(a), { answer: taken.answer, candidates: await bob.evaluate(() => window.bm.rtc.candidates) })
  await until(other, () => window.bm.other.channel.readyState === 'open')
  await bob.evaluate(() => { window.letGo() })
  await bob.evaluate(() => new Promise((r) => { setTimeout(r, 300) }))
  await other.evaluate(() => window.bm.other.channel.send('"other"'))
  await bob.evaluate(() => new Promise((r) => { setTimeout(r, 300) }))
  expect(await status(bob)).toMatchObject({ bound: false, failure: null })
  expect(await bob.evaluate(() => window.bm.rtc.inbox)).toEqual([])
})

test('an offer that another one replaces, at any moment, is refused and does not wait for ever', async ({ servers, open }) => {
  const { bob } = await pair(open, servers.a, { identity: true })
  const other = await open(servers.a, { isolated: true })
  await exposeHostCandidates(other)
  const [first, second] = [await other.evaluate(() => window.bm.otherOffer()), await other.evaluate(() => window.bm.otherOffer())]
  const results = await bob.evaluate(async ([one, two]) => {
    const conn = window.bm.rtc.fresh()
    const late = () => new Promise((r) => { setTimeout(r, 5000, 'nothing') })
    const out = []
    for (let i = 0; i < 40; i++) {
      const slow = conn.handleOffer(one).then(() => 'answered', (e) => (e.superseded ? 'superseded' : e.message))
      await new Promise((r) => { setTimeout(r, i % 8) })
      const answer = await conn.handleOffer(two)
      out.push([await Promise.race([slow, late()]), answer.type])
      if (out.at(-1)[0] === 'nothing') break
    }
    return out
  }, [first, second])
  for (const [one, two] of results) {
    expect(['answered', 'superseded']).toContain(one)
    expect(two).toBe('answer')
  }
  expect(results.some(([one]) => one === 'superseded')).toBe(true)
})
