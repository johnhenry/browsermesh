import { test, expect } from './fixtures.mjs'
import { PodIdentity } from '@johnhenry/browsermesh-primitives'
import { createDescriptor, signDescriptor, publicKeyOf } from '@johnhenry/browsermesh-realm'

// Realms stage 5 (#479), slice 1: the FULL node, `createMeshNode({ realm })`, boots in a page.
//
// `docs/design/realms.md` names `createMeshNode({ realm })` as the way a node joins a realm, and until this spec no browser
// test had loaded `createMeshNode` at all: the harness wires its pieces by hand, and the one node it builds comes from
// `createLeanMeshNode`, which has no `realm` option. So the unknown here is not the realm exchange (the Node tests and
// examples 26 and 28 cover it), it is whether the apps package root, every service module it imports, and the lazily imported
// `@johnhenry/browsermesh-realm` load and run under this harness's strict Content-Security-Policy. The fixture fails the test
// on any CSP violation, uncaught page error or console error.
//
// The realm is made HERE, in the test process, with the realm package (as `packages/browsermesh-apps/test/helpers/realm-fixtures.mjs`
// does), and the page is handed the signed descriptor text: no root or issuer key is ever in a page. The later slices of #479
// (an invite-mode join, a stranger held and dropped, renewal and revocation, an open-mode join) build on `bm.realmNode()`.

const nowS = () => Math.floor(Date.now() / 1000)
const ROLES = {
  guest: ['mesh:link:connect', 'protocol:mcp:open'],
  member: ['mesh:link:connect', 'mcp:search:call', 'protocol:mcp:open'],
}

/** A signed invite-mode realm descriptor, and the `realm` option a node of that realm takes (plain data). */
async function makeRealm() {
  const root = await PodIdentity.generate()
  const issuer = await PodIdentity.generate()
  const descriptor = await createDescriptor({
    name: 'browser realm', serial: 1, epoch: 0, mode: 'invite',
    root: { key: await publicKeyOf(root), chain: [] },
    issuers: [{ key: await publicKeyOf(issuer), notAfter: nowS() + 30 * 86400 }],
    roles: ROLES,
    rendezvous: { signaling: [], relays: ['wss://relay.invalid'], ice: [], bootstrap: [] },
    ttl: 86400,
  })
  const signed = await signDescriptor(descriptor, root)
  return { id: descriptor.id, option: { pinnedId: descriptor.id, descriptor: signed.text, policy: { [descriptor.id]: { roles: ROLES } } } }
}

test('createMeshNode({ realm }) boots in a page under the strict policy: node.realm is there and holds the descriptor', async ({ servers, open }) => {
  const realm = await makeRealm()
  const page = await open(servers.a, { isolated: true })

  const got = await page.evaluate((option) => window.bm.realmNode({ realm: option }), realm.option)

  expect(got.podId).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(got.samePod, 'the node runs under the identity it was given').toBe(true)
  expect(got.hasRealm, 'node.realm exists').toBe(true)
  expect(got.realmApi).toEqual(expect.arrayContaining(['present', 'renew', 'setCredential', 'status']))
  expect(got.realmPackageLoaded, 'the realm package was imported by the page').toBe(true)
  expect(got.status).toMatchObject({
    realmId: realm.id,
    holdsDescriptor: true,
    serial: 1,
    epoch: 0,
    mode: 'invite',
    credential: 'none',
    grants: 0,
    autoRenewArmed: false,
  })
  expect(got.status.peers).toEqual([])

  // The point of the slice, said here as well as by the fixture: nothing the full node imports or runs broke the policy.
  expect(await page.evaluate(() => window.bm.violations)).toEqual([])

  await page.evaluate(() => window.bm.realmNodeStop())
  expect(await page.evaluate(() => window.bm.realmNodeStatus())).toBe(null)
})

test('createMeshNode() without the realm option boots in a page too, and never loads the realm package', async ({ servers, open }) => {
  const page = await open(servers.a, { isolated: true })

  const got = await page.evaluate(() => window.bm.realmNode())

  expect(got.podId).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(got.samePod).toBe(true)
  expect(got.hasRealm).toBe(false)
  expect(got.realmPackageLoaded, 'an optional peer the node did not ask for is not fetched').toBe(false)
  expect(await page.evaluate(() => window.bm.violations)).toEqual([])

  await page.evaluate(() => window.bm.realmNodeStop())
})
