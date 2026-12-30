import { test, expect, until, connectRtc } from './fixtures.mjs'

// A page goes away, and the other end of its WebRTC connection hears of it at once (#576).

const IDS = { a: 'pod-alice', b: 'pod-bob' }
/** How the page of alice goes away for good. `runBeforeUnload`: as when a person closes the tab, with `pagehide`. */
const ends = {
  'the tab is closed': (page) => page.close({ runBeforeUnload: true }),
  'the page is reloaded': (page) => page.reload(),
}

for (const [how, end] of Object.entries(ends)) {
  test(`${how}: the peer hears of it within 3 s`, async ({ servers, open }) => {
    const { alice, bob } = await connectRtc(open, servers.a)
    await end(alice)
    await bob.waitForFunction(() => window.bm.rtc.conn.state === 'closed', undefined, { timeout: 3000 })
  })
}

test('closeOnPageHide: false: a closed tab in Chromium still counts as connected after 3 s', async ({ servers, open, browserName }) => {
  test.skip(browserName !== 'chromium', 'the other browsers close the connection by themselves')
  const { alice, bob } = await connectRtc(open, servers.a, IDS, { closeOnPageHide: false })
  await alice.close({ runBeforeUnload: true })
  await bob.waitForTimeout(3000)
  expect(await bob.evaluate(() => window.bm.rtc.conn.state)).toBe('connected')
})

test('the page that comes after a reload connects, and stays connected', async ({ servers, open }) => {
  const { alice, bob } = await connectRtc(open, servers.a)
  await alice.reload()
  await alice.waitForFunction(() => window.bmReady === true)
  await alice.evaluate((i) => window.bm.rtcRegister({ local: i.a, remote: i.b }), IDS)
  await alice.evaluate(() => window.bm.rtcOffer())
  await until(alice, () => window.bm.rtcOpen())
  await until(bob, () => window.bm.rtcOpen())
  await bob.waitForTimeout(2000)
  await alice.evaluate(() => window.bm.rtcSend({ after: 'reload' }))
  await until(bob, () => window.bm.rtc.inbox.length === 1)
  expect(await bob.evaluate(() => window.bm.rtc.inbox)).toEqual([{ after: 'reload' }])
})
