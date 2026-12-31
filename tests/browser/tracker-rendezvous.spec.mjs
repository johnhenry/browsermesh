import { test, expect, until, exposeHostCandidates } from './fixtures.mjs'

// Two pages, each in its own browser context, that have only a tracker and a topic in common (#506): no signalling server.

async function pages(open, origin) {
  const [alice, bob] = [await open(origin, { isolated: true }), await open(origin, { isolated: true })]
  await exposeHostCandidates(alice)
  await exposeHostCandidates(bob)
  return { alice, bob }
}

test('two pages meet through a tracker, prove who they are, and go on without it', async ({ servers, open }) => {
  const { tracker } = servers.a
  tracker.seen.length = 0
  const { alice, bob } = await pages(open, servers.a)
  const topic = `browser-${crypto.randomUUID()}`
  const a = await alice.evaluate((t) => window.bm.trackerNode({ topic: t }), topic)
  await until(alice, () => window.bm.met.events.some((e) => e.type === 'announced'))
  const b = await bob.evaluate((t) => window.bm.trackerNode({ topic: t }), topic)
  for (const [page, peer] of [[alice, b], [bob, a]]) {
    await until(page, () => window.bm.met.node.rendezvous.status().state === 'linked')
    await until(page, () => window.bm.metPeers().length === 1)
    expect(await page.evaluate(() => window.bm.metPeers())).toEqual([{ pubKey: peer, transport: 'webrtc', identityProven: true }])
  }
  await expect.poll(() => tracker.size).toBe(0)
  await alice.evaluate((to) => window.bm.met.node.sendTo(to, { type: 'hello', from: 'alice' }), b)
  await bob.evaluate((to) => window.bm.met.node.sendTo(to, { type: 'hello', from: 'bob' }), a)
  await until(alice, () => window.bm.met.inbox.length === 1)
  await until(bob, () => window.bm.met.inbox.length === 1)
  expect((await bob.evaluate(() => window.bm.met.inbox))[0].from).toBe(a)

  expect(tracker.seen.length).toBeGreaterThan(2)
  for (const text of tracker.seen) for (const secret of [topic, a, b, 'candidate', 'fingerprint']) expect(text).not.toContain(secret)
})

test('a tracker that gives the answer of somebody else gets no link', async ({ servers, open }) => {
  const { tracker } = servers.a
  const { alice, bob } = await pages(open, servers.a)
  const topic = `browser-${crypto.randomUUID()}`
  const event = (page, type) => until(page, (t) => window.bm.met.events.some((e) => e.type === t), type)
  // It knows the topic, so it can read and make every message. It cannot sign for a pod.
  const { seal, topicKeys, unseal } = await import('../../packages/browsermesh-apps/src/internal/tracker-client.mjs')
  const keys = await topicKeys(topic)
  const liar = 'L'.repeat(43)
  tracker.change = async (message) => {
    if (!message.answer) return message
    const payload = await unseal(keys, 'answer', message.answer.sdp)
    return { ...message, answer: { type: 'answer', sdp: await seal(keys, 'answer', { ...payload, from: liar }) } }
  }
  try {
    await alice.evaluate((t) => window.bm.trackerNode({ topic: t }), topic)
    await event(alice, 'announced')
    await bob.evaluate((t) => window.bm.trackerNode({ topic: t }), topic)
    // Only `bob` made his offers when somebody was there, so the answer goes to him.
    await event(bob, 'link-failed')
    expect(await bob.evaluate(() => window.bm.met.events.find((e) => e.type === 'link-failed'))).toMatchObject({ podId: liar })
    for (const page of [alice, bob]) expect(await page.evaluate(() => window.bm.metPeers())).toEqual([])
  } finally { tracker.change = null }
})
