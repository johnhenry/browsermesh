import { test, expect } from './fixtures.mjs'

// The default worker of SharedWorkerRelayStrategy, not an injected one: two pages of one origin have to end up on the
// SAME SharedWorker, which a browser decides by its URL and name. The page on another port is another origin.

const query = { 'worker-src': 'data' }

/** Start the strategy in a page or frame and announce `podId`. */
const join = (page, podId) => page.evaluate(async (id) => {
  const { SharedWorkerRelayStrategy, DiscoveryRecord } = await import('@johnhenry/browsermesh-discovery')
  window.strategy = new SharedWorkerRelayStrategy()
  await window.strategy.start()
  await window.strategy.announce(new DiscoveryRecord({ podId: id }))
}, podId)
// query() answers from what has arrived so far, and asks the worker for the next time.
const found = (page) => page.evaluate(async () => (await window.strategy.query()).map((r) => r.podId).sort())
const stop = (page) => page.evaluate(() => window.strategy.stop())

test('two pages of one origin find each other through the default SharedWorker; another origin does not', async ({ servers, open }) => {
  const pages = [await open(servers.a, { query }), await open(servers.a, { query }), await open(servers.b, { query })]
  // At once, so that both pages of the first origin may store a token.
  await Promise.all(['pod-one', 'pod-two', 'pod-elsewhere'].map((id, i) => join(pages[i], id)))
  await expect.poll(() => found(pages[0])).toEqual(['pod-two'])
  await expect.poll(() => found(pages[1])).toEqual(['pod-one'])
  expect(await found(pages[2])).toEqual([])
  for (const page of pages) await stop(page)
})

test('a page embedded in another site does not meet the pages of its origin outside', async ({ servers, open }) => {
  // `localhost` and `127.0.0.1` are two sites, so the storage of the framed pages is partitioned.
  const embedder = `http://localhost:${new URL(servers.b.origin).port}`
  const top = await open({ origin: embedder }, { query: { 'frame-src': servers.a.origin, isolated: 'no' } })
  const frames = []
  for (const n of [1, 2]) {
    const src = `${servers.a.origin}/?${new URLSearchParams({ ...query, isolated: 'no', 'frame-ancestors': embedder, n })}`
    await top.evaluate((url) => {
      const frame = document.createElement('iframe')
      frame.src = url
      document.body.append(frame)
    }, src)
    await expect.poll(() => top.frames().some((f) => f.url() === src)).toBe(true)
    frames.push(top.frames().find((f) => f.url() === src))
    await frames.at(-1).waitForFunction(() => window.bmReady === true)
  }
  const plain = { query: { ...query, isolated: 'no' } }
  const outside = [await open(servers.a, plain), await open(servers.a, plain)]
  for (const [i, page] of [...outside, ...frames].entries()) await join(page, `pod-${i}`)
  await expect.poll(() => found(outside[0])).toEqual(['pod-1'])
  await expect.poll(() => found(outside[1])).toEqual(['pod-0'])
  // Where the browser gives frames of another site a shared worker, the two frames meet each other and nobody else.
  await expect.poll(() => found(frames[0])).toEqual(['pod-3'])
  await expect.poll(() => found(frames[1])).toEqual(['pod-2'])
  for (const page of [...outside, ...frames]) expect(await found(page)).toHaveLength(1)
  for (const page of [...outside, ...frames]) await stop(page)
})

test('start() rejects when the page\'s Content-Security-Policy blocks the default worker', async ({ servers, open }) => {
  // The policy of a probe page is the strict one, without `worker-src`; its violations are not failures.
  const page = await open(servers.a, { probe: true })
  const result = await page.evaluate(async () => {
    const { SharedWorkerRelayStrategy } = await import('@johnhenry/browsermesh-discovery')
    const strategy = new SharedWorkerRelayStrategy()
    const error = await strategy.start().then(() => null, (err) => String(err))
    return { error, active: strategy.active }
  })
  expect(result.error).toMatch(/did not start.*worker-src data:/)
  expect(result.active).toBe(false)
})
