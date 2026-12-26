import { test, expect, exposeHostCandidates, until } from './fixtures.mjs'
import { PodIdentity } from '@johnhenry/browsermesh-primitives'
import { createDescriptor, signDescriptor, issueCredential, publicKeyOf } from '@johnhenry/browsermesh-realm'

// Realms stage 5 (#479), slices 2 to 5: pages join a realm over real WebRTC. Every node is the full one, `createMeshNode({ realm })`
// (`realm-node.spec.mjs` shows that it boots), each in its own browser context, linked through the local /signaling.
//
// The realm is made in the test process, and so is every credential: a page is handed signed text only, never a root or issuer key.
// The host page serves two protocols, `mcp` and `notes`. A role that has `protocol:mcp:open` may open the first; no role has the
// second. The answers come from the host's own access check, not from the harness.

const nowS = () => Math.floor(Date.now() / 1000)
const HOUR = 3600
const ROLES = {
  guest: ['mesh:link:connect', 'protocol:mcp:open'],
  member: ['mesh:link:connect', 'mcp:search:call', 'protocol:mcp:open'],
}
const SCOPES = [...ROLES.member, 'protocol:notes:open', 'notes:doc:edit']

async function makeRealm(over = {}) {
  const root = await PodIdentity.generate()
  const issuer = await PodIdentity.generate()
  const rootKey = await publicKeyOf(root)
  const issuers = [{ key: await publicKeyOf(issuer), notAfter: nowS() + 30 * 86400 }]
  const sign = async (fields = {}) => {
    const descriptor = await createDescriptor({
      name: 'browser realm', serial: 1, epoch: 0, mode: 'invite', root: { key: rootKey, chain: [] }, issuers, roles: ROLES,
      rendezvous: { signaling: [], relays: ['wss://relay.invalid'], ice: [], bootstrap: [] }, ttl: 86400, ...over, ...fields,
    })
    return { id: descriptor.id, text: (await signDescriptor(descriptor, root)).text }
  }
  const { id, text } = await sign()
  return {
    id,
    /** The `realm` option, as plain data. Only a host needs `policy`: what it lets the realm's roles do. */
    option: (more = {}) => ({ pinnedId: id, descriptor: text, policy: { [id]: { roles: ROLES } }, ...more }),
    /** A later descriptor of this realm. */
    next: async (fields) => (await sign(fields)).text,
    credential: async (subject, more = {}) => (await issueCredential({
      realm: id, subject, role: 'member', serial: 1, notBefore: nowS() - 10, notAfter: nowS() + HOUR, epoch: 0, ...more,
    }, issuer)).text,
  }
}

/** A page with a node on it. `realm`: the option, absent for a node that knows nothing of realms. */
async function nodePage(open, origin, options = {}) {
  const page = await open(origin, { isolated: true })
  await exposeHostCandidates(page)
  const { podId } = await page.evaluate((o) => window.bm.realmNode(o), options)
  return { page, podId }
}

const hostPage = (open, origin, realm, more) => nodePage(open, origin, { realm: realm.option(more), label: 'host', serve: ['mcp', 'notes'] })
const present = (member, host, credential) => member.page.evaluate(([to, c]) => window.bm.realmPresent(to, c), [host.podId, credential])
const call = (member, host, name, message = 'hi') => member.page.evaluate(([to, n, m]) => window.bm.realmCall(to, n, m), [host.podId, name, message])
const grants = (host, member) => host.page.evaluate((peer) => window.bm.realmGrants(peer), member.podId)
const allowed = (host, member) => host.page.evaluate(([peer, scopes]) => window.bm.realmAllowed(peer, scopes), [member.podId, SCOPES])

async function stop(...nodes) {
  for (const { page } of nodes) await page.evaluate(() => window.bm.realmNodeStop())
}

test('invite mode: a page with a credential is admitted and holds its role only; without one it is refused', async ({ servers, open }) => {
  const realm = await makeRealm()
  const host = await hostPage(open, servers.a, realm)
  const member = await nodePage(open, servers.a, { realm: realm.option({ policy: {} }), label: 'member' })
  expect(await allowed(host, member), 'nothing before the credential').toEqual([])

  expect(await present(member, host, await realm.credential(member.podId))).toMatchObject({ ok: true, role: 'member' })
  await until(host.page, (peer) => window.bm.realmHasSession(peer), member.podId)
  expect(await host.page.evaluate(() => window.bm.realmAdmission())).toMatchObject({ opened: 1, promoted: 1, restricted: 0 })
  expect(await allowed(host, member)).toEqual(ROLES.member)

  expect(await call(member, host, 'mcp')).toEqual({ ok: true, answer: { from: member.podId, echo: 'hi' } })
  expect(await call(member, host, 'notes'), 'outside the role').toEqual({ ok: false, reason: 'not-authorized' })

  // Somebody without a credential, and somebody with a credential of somebody else.
  const stranger = await nodePage(open, servers.a, { realm: realm.option({ policy: {} }), label: 'stranger' })
  expect(await present(stranger, host, null)).toMatchObject({ ok: false, reason: 'no-credential' })
  const thief = await nodePage(open, servers.a, { realm: realm.option({ policy: {} }), label: 'thief' })
  expect(await present(thief, host, await realm.credential(member.podId, { serial: 2 }))).toMatchObject({ ok: false, reason: 'subject-mismatch' })
  for (const outsider of [stranger, thief]) {
    expect(await allowed(host, outsider)).toEqual([])
    expect(await host.page.evaluate((peer) => window.bm.realmHasSession(peer), outsider.podId)).toBe(false)
  }
  await stop(stranger, thief, member, host)
})

test('a stranger that presents nothing is held on a restricted link, counted against the cap, and dropped at the deadline', async ({ servers, open }) => {
  const realm = await makeRealm()
  const host = await hostPage(open, servers.a, realm, { admission: { maxRestricted: 1, deadlineMs: 12_000 } })
  // Nodes without the realm option: they do not answer the host's hello.
  const first = await nodePage(open, servers.a, { label: 'first' })
  const second = await nodePage(open, servers.a, { label: 'second' })

  await first.page.evaluate((to) => window.bm.realmConnect(to), host.podId)
  await until(host.page, () => window.bm.realmAdmission().restricted === 1)
  expect(await host.page.evaluate((peer) => window.bm.realmHasSession(peer), first.podId), 'held, not a session').toBe(false)
  expect(await allowed(host, first)).toEqual([])

  await second.page.evaluate((to) => window.bm.realmConnect(to), host.podId)
  await until(host.page, () => window.bm.realmAdmission().refusedFull === 1)
  expect(await host.page.evaluate(() => window.bm.realmEvents('refused'))).toEqual([{ type: 'refused', peerKey: second.podId, transport: 'webrtc', reason: 'restricted-full' }])

  await until(host.page, () => window.bm.realmAdmission().deadlines === 1)
  expect(await host.page.evaluate(() => window.bm.realmEvents('closed'))).toEqual([{ type: 'closed', peerKey: first.podId, transport: 'webrtc', reason: 'deadline' }])
  expect(await host.page.evaluate(() => window.bm.realmAdmission())).toMatchObject({ opened: 1, promoted: 0, restricted: 0 })
  // Both strangers see their link go.
  for (const stranger of [first, second]) await until(stranger.page, (to) => !window.bm.realmHasSession(to), host.podId)
  await stop(first, second, host)
})

test('renewal over the realm protocol replaces the grant; when the credential runs out the grant and the open channel end', async ({ servers, open }) => {
  const realm = await makeRealm()
  const host = await hostPage(open, servers.a, realm)
  const member = await nodePage(open, servers.a, { realm: realm.option({ policy: {} }), label: 'member' })
  expect(await present(member, host, await realm.credential(member.podId))).toMatchObject({ ok: true })
  expect(await call(member, host, 'mcp')).toMatchObject({ ok: true })

  const renew = async (more) => member.page.evaluate(([to, c]) => window.bm.realmRenew(to, c), [host.podId, await realm.credential(member.podId, more)])
  expect(await renew({ serial: 2, notAfter: nowS() + 2 * HOUR })).toMatchObject({ ok: true, role: 'member' })
  expect(await grants(host, member)).toMatchObject([{ role: 'member', serial: 2 }])
  expect(await member.page.evaluate(() => window.bm.realmCallOpen('mcp')), 'the channel outlives the renewal').toBe(true)
  expect(await renew({ serial: 1 }), 'an older credential').toMatchObject({ ok: false, reason: 'stale-serial' })
  expect(await grants(host, member)).toMatchObject([{ serial: 2 }])

  expect(await renew({ serial: 3, notAfter: nowS() + 6 })).toMatchObject({ ok: true })
  await until(member.page, () => !window.bm.realmCallOpen('mcp'))
  expect(await grants(host, member)).toEqual([])
  expect(await allowed(host, member)).toEqual([])
  expect(await call(member, host, 'mcp')).toEqual({ ok: false, reason: 'not-authorized' })
  await stop(member, host)
})

test('a new epoch ends the grants of the one before; so does a revoked serial, for that member only', async ({ servers, open }) => {
  const realm = await makeRealm()
  const host = await hostPage(open, servers.a, realm)
  const alice = await nodePage(open, servers.a, { realm: realm.option({ policy: {} }), label: 'alice' })
  const bob = await nodePage(open, servers.a, { realm: realm.option({ policy: {} }), label: 'bob' })
  expect(await present(alice, host, await realm.credential(alice.podId, { serial: 7 }))).toMatchObject({ ok: true })
  expect(await present(bob, host, await realm.credential(bob.podId, { serial: 8 }))).toMatchObject({ ok: true })
  for (const member of [alice, bob]) expect(await call(member, host, 'mcp')).toMatchObject({ ok: true })
  const offer = async (fields) => host.page.evaluate((text) => window.bm.realmOffer(text), await realm.next(fields))

  expect(await offer({ serial: 2, revoked: [7] })).toBe(true)
  await until(alice.page, () => !window.bm.realmCallOpen('mcp'))
  expect(await grants(host, alice)).toEqual([])
  expect(await call(alice, host, 'mcp')).toEqual({ ok: false, reason: 'not-authorized' })
  expect(await grants(host, bob)).toMatchObject([{ serial: 8, epoch: 0 }])
  expect(await bob.page.evaluate(() => window.bm.realmCallOpen('mcp')), 'the other member keeps its channel').toBe(true)

  expect(await offer({ serial: 3, epoch: 1, revoked: [7] })).toBe(true)
  await until(bob.page, () => !window.bm.realmCallOpen('mcp'))
  expect(await grants(host, bob)).toEqual([])
  expect(await call(bob, host, 'mcp')).toEqual({ ok: false, reason: 'not-authorized' })
  expect(await host.page.evaluate(() => window.bm.realmNodeStatus())).toMatchObject({ serial: 3, epoch: 1, grants: 0 })
  await stop(alice, bob, host)
})

test('open mode: a page with no credential joins as a guest, with the guest role only', async ({ servers, open }) => {
  const realm = await makeRealm({ mode: 'open' })
  const host = await hostPage(open, servers.a, realm)
  const guest = await nodePage(open, servers.a, { realm: realm.option({ policy: {} }), label: 'guest' })

  expect(await present(guest, host, null)).toMatchObject({ ok: true, role: 'guest' })
  expect(await allowed(host, guest)).toEqual(ROLES.guest)
  expect(await call(guest, host, 'mcp')).toMatchObject({ ok: true })
  expect(await call(guest, host, 'notes')).toEqual({ ok: false, reason: 'not-authorized' })
  await stop(guest, host)
})
