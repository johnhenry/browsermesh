import { test, expect, until, exposeHostCandidates } from './fixtures.mjs'

// A fresh offer for a WebRTC connection that is open. It goes on until the new one has proven the identity of the peer or, for a
// peer that proves nothing, until the open one is dead (`handleOffer()` in browsermesh-transport).

/** Two connected pages. Both give a fresh offer to the connection they have, and leave it open when the page goes away. */
async function pair(open, origin, { identity, ...more }) {
  const alice = await open(origin, { isolated: true })
  const bob = await open(origin, { isolated: true })
  for (const page of [alice, bob]) await exposeHostCandidates(page)
  const make = async (page, name) => (identity
    ? page.evaluate(async () => { const id = await window.bm.rtcIdentityCreate(); await window.bm.rtcIdentityKeep(); return id })
    : name)
  const ids = { a: await make(alice, 'pod-alice'), b: await make(bob, 'pod-bob') }
  const options = { ...more, identity, keep: true, closeOnPageHide: false }
  await alice.evaluate((o) => window.bm.rtcRegister(o), { ...options, local: ids.a, remote: ids.b })
  await bob.evaluate((o) => window.bm.rtcRegister(o), { ...options, local: ids.b, remote: ids.a })
  await alice.evaluate(() => window.bm.rtcOffer())
  for (const page of [alice, bob]) await until(page, () => window.bm.rtcOpen())
  return { alice, bob, ids, options }
}

async function carries({ alice, bob }, what) {
  for (const [from, to] of [[alice, bob], [bob, alice]]) {
    await to.evaluate(() => { window.bm.rtc.inbox.length = 0 })
    await from.evaluate((text) => window.bm.rtcSend({ text }), what)
    await until(to, () => window.bm.rtc.inbox.length > 0)
    expect(await to.evaluate(() => window.bm.rtc.inbox)).toEqual([{ text: what }])
  }
}

for (const identity of [true, false]) {
  test(`a tab that is closed without closing its connection, and opened again, is back, ${identity ? 'with' : 'without'} identity binding`, async ({ servers, open, browserName }) => {
    const { alice: first, bob, ids, options } = await pair(open, servers.a, { identity })
    await bob.evaluate(() => {
      window.first = window.bm.rtc.conn
      window.replaced = 0
      window.first.onReplaced(() => { window.replaced += 1 })
    })
    const gone = Date.now()
    // Not a reload: the peer hears of that one in Chromium too, and has no open connection then.
    const context = first.context()
    await first.close()
    const alice = await context.newPage()
    await alice.goto(`${servers.a.origin}/`)
    await alice.waitForFunction(() => window.bmReady === true)
    await exposeHostCandidates(alice)
    if (identity) expect(await alice.evaluate(() => window.bm.rtcIdentityRestore())).toBe(ids.a)
    await alice.evaluate((o) => window.bm.rtcRegister(o), { ...options, local: ids.a, remote: ids.b })
    const before = await bob.evaluate(() => window.bm.rtcOpen())
    // Chromium does not tell the peer of a closed tab, so there the new connection has to take the place of an open one. If this fails,
    // the rest would only test a connection to a peer that has none.
    if (browserName === 'chromium') expect(before, 'Chromium: after the tab was closed, bob still takes the old connection for open').toBe(true)
    const offered = Date.now()
    await alice.evaluate(() => window.bm.rtcOffer())
    await until(alice, () => window.bm.rtcOpen())
    await alice.evaluate(() => window.bm.rtcSend({ after: 'closing' }))
    await bob.waitForFunction(() => window.bm.rtc.inbox.length > 0, undefined, { timeout: 40_000 })
    const back = Date.now()
    console.log(`MEASURED ${browserName}, ${identity ? 'with' : 'without'} binding: back ${back - offered} ms after the offer, ${back - gone} ms after the tab was closed; bob's connection was ${before ? 'still open' : 'closed'} when the offer came`)
    expect(await bob.evaluate(() => window.bm.rtc.inbox)).toEqual([{ after: 'closing' }])
    if (browserName === 'chromium') expect(await bob.evaluate(() => [window.bm.rtc.conn === window.first, window.replaced]), 'the same instance, taken over once').toEqual([true, 1])
    // With a proof it need not wait until the one before is dead.
    if (identity) expect(back - offered).toBeLessThan(4000)
    await carries({ alice, bob }, 'after it is back')
  })
}

for (const [who, options] of Object.entries({
  'identity binding, and a peer that does not sign': { identity: true, unsigned: true, bindingTimeoutMs: 2000 },
  'no identity binding': { identity: false },
})) {
  test(`an offer of somebody else leaves the open connection as it is: ${who}`, async ({ servers, open }) => {
    const p = await pair(open, servers.a, options)
    const other = await open(servers.a, { isolated: true })
    await exposeHostCandidates(other)
    for (let round = 0; round < 3; round += 1) {
      const taken = await p.bob.evaluate((o) => window.bm.rtcTakeAll(o), await other.evaluate(() => window.bm.otherOffer()))
      expect(taken).toMatchObject({ answer: { type: 'answer' }, complete: true })
      await other.evaluate((a) => window.bm.otherAnswered(a), taken)
      await until(other, () => window.bm.other.channel.readyState === 'open')
      await p.bob.evaluate(() => { window.bm.rtc.inbox.length = 0 })
      await other.evaluate(() => window.bm.other.channel.send('"other"'))
      await other.evaluate(() => new Promise((r) => { setTimeout(r, 300) }))
      expect(await p.bob.evaluate(() => [window.bm.rtcOpen(), window.bm.rtc.inbox]), 'open, and nothing of the other one is delivered').toEqual([true, []])
      await carries(p, `round ${round}`)
      // `other` is a new connection in each round. All it may get is the proof of bob's identity.
      await other.waitForTimeout(200)
      expect((await other.evaluate(() => window.bm.other.got)).filter((text) => !text.includes('mesh:bind')), 'what the other one got').toEqual([])
    }
    if (options.identity) {
      // `false` when it is given up now, null when it was before.
      expect([false, null]).toContain(await p.bob.evaluate(() => window.bm.rtc.conn.replacing))
      await carries(p, 'after it was given up')
    }
  })
}

test('an old signed offer of the peer that is sent again leaves the open connection as it is', async ({ servers, open }) => {
  const p = await pair(open, servers.a, { identity: true, requireSignedDescription: true })
  const offer = await p.alice.evaluate(() => window.bm.rtcOldOffer())
  expect(offer.auth).toBeTruthy()
  for (let round = 0; round < 3; round += 1) {
    expect(await p.bob.evaluate((o) => window.bm.rtcTakeAll(o), offer)).toMatchObject({ answer: { type: 'answer' } })
    await carries(p, `round ${round}`)
  }
  await p.bob.waitForTimeout(3000)
  expect(await p.bob.evaluate(() => window.bm.rtcStatus())).toMatchObject({ state: 'connected', bound: true, failure: null })
  await carries(p, 'at the end')
})
