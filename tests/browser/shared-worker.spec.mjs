import { test, expect } from './fixtures.mjs'

// The default worker of SharedWorkerRelayStrategy, not an injected one: two pages of one origin have to end up on the
// SAME SharedWorker, which a browser decides by its URL and name. The page on another port is another origin.

test('two pages of one origin find each other through the default SharedWorker; another origin does not', async ({ servers, open }) => {
  const query = { 'worker-src': 'data' }
  const pages = [await open(servers.a, { query }), await open(servers.a, { query }), await open(servers.b, { query })]
  const ids = ['pod-one', 'pod-two', 'pod-elsewhere']
  for (const [i, page] of pages.entries()) {
    await page.evaluate(async (podId) => {
      const { SharedWorkerRelayStrategy, DiscoveryRecord } = await import('@johnhenry/browsermesh-discovery')
      window.strategy = new SharedWorkerRelayStrategy()
      await window.strategy.start()
      await window.strategy.announce(new DiscoveryRecord({ podId }))
    }, ids[i])
  }
  // query() answers from what has arrived so far, and asks the worker for the next time.
  const found = (page) => page.evaluate(async () => (await window.strategy.query()).map((r) => r.podId))
  await expect.poll(() => found(pages[0])).toEqual(['pod-two'])
  await expect.poll(() => found(pages[1])).toEqual(['pod-one'])
  expect(await found(pages[2])).toEqual([])
  for (const page of pages) await page.evaluate(() => window.strategy.stop())
})
