// Run with: node --import ./test/_setup-globals.mjs --test test/tracker-rendezvous-spike.test.mjs
//
// Spike for docs/design/tracker-rendezvous.md (#506): what a WebTorrent tracker does with what the design wants to
// send through it, checked against the reference server (`bittorrent-tracker`, in the tree through the devDependency
// `webtorrent`) on a loopback port. No WebRTC here: the members are plain WebSockets speaking the tracker protocol.
// test/real-peer/tracker-rendezvous-spike.test.mjs links two real peers the same way.
//
// What the design leans on, each a test below:
//   - the tracker passes the `sdp` string of an offer and of an answer through unchanged, whatever is in it;
//   - the tracker, not the offerer, picks who gets an offer: one offer per other member, never the offerer;
//   - an offer announced while nobody else is there is dropped, not kept for the next arrival;
//   - `stopped` takes a member out: it is handed no more offers;
//   - a sealed description that was altered, or sealed for another topic or the other leg, does not open.
import { describe, it, before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  loadTrackerServer, startLocalTracker, trackerSocket, topicInfoHash, topicSealKey, sealDescription, openDescription,
  toBinaryString, SEAL_PREFIX,
} from './helpers/tracker-rendezvous-spike.mjs'

const Server = await loadTrackerServer()
if (!Server && process.env.REQUIRE_TRACKER_SPIKE) {
  throw new Error('REQUIRE_TRACKER_SPIKE is set but `bittorrent-tracker` did not load, so this suite would have skipped and reported success.')
}
const describeIfTracker = Server ? describe : describe.skip
if (!Server) describe('tracker rendezvous spike', () => { it('skipped: `bittorrent-tracker` (through the devDependency `webtorrent`) is not installed', () => {}) })

const hex = (bytes) => Buffer.from(bytes).toString('hex')
const offerId = () => crypto.getRandomValues(new Uint8Array(20))

describe('topic to info hash, and the seal', () => {
  it('the info hash is the first 20 bytes of SHA-256("browsermesh-topic-v1" || 0x00 || topic): pinned', async () => {
    assert.equal(hex(await topicInfoHash('realm-test-topic')), '0a69aed78d84cd6867468361c22aa057edc7a4dd')
    assert.equal((await topicInfoHash('realm-test-topic')).length, 20)
    assert.notEqual(hex(await topicInfoHash('realm-test-topic')), hex(await topicInfoHash('realm-test-topic ')))
  })

  it('a sealed description opens with the topic key, on its own info hash and leg only', async () => {
    const infoHash = await topicInfoHash('topic-a')
    const key = await topicSealKey('topic-a')
    const payload = { v: 1, from: 'pod-a', ts: 1, sdp: 'v=0\r\n', candidates: [] }
    const box = await sealDescription(key, infoHash, 'offer', payload)
    assert.ok(box.startsWith(SEAL_PREFIX))
    assert.ok(!box.includes('v=0'), 'no SDP in the clear')
    assert.deepEqual(await openDescription(key, infoHash, 'offer', box), payload)

    assert.equal(await openDescription(key, infoHash, 'answer', box), null, 'an offer is not an answer')
    assert.equal(await openDescription(await topicSealKey('topic-b'), infoHash, 'offer', box), null, 'another topic\'s key')
    assert.equal(await openDescription(key, await topicInfoHash('topic-b'), 'offer', box), null, 'another info hash')
    const i = SEAL_PREFIX.length + 20
    const altered = box.slice(0, i) + (box[i] === 'A' ? 'B' : 'A') + box.slice(i + 1)
    assert.equal(await openDescription(key, infoHash, 'offer', altered), null, 'one character changed')
    for (const junk of ['', 'v=0', SEAL_PREFIX, `${SEAL_PREFIX}AAAA`, null, 5]) assert.equal(await openDescription(key, infoHash, 'offer', junk), null)
  })

  it('two seals of the same description differ (a fresh nonce each time)', async () => {
    const infoHash = await topicInfoHash('topic-a')
    const key = await topicSealKey('topic-a')
    assert.notEqual(await sealDescription(key, infoHash, 'offer', { sdp: 'x' }), await sealDescription(key, infoHash, 'offer', { sdp: 'x' }))
  })
})

describeIfTracker('a local bittorrent-tracker as the carrier', () => {
  let tracker
  let infoHash
  const sockets = []
  const join = async (hash = infoHash) => { const s = await trackerSocket(tracker.url, hash); sockets.push(s); return s }
  /** A round trip on `socket`: everything the tracker sent it before now has arrived when this resolves. */
  const settled = async (socket) => {
    const responses = () => socket.received.filter((m) => m.interval !== undefined).length
    const before = responses()
    socket.announce({ event: 'update' })
    await socket.until(() => responses() > before, 'the tracker\'s response to an update')
  }

  before(async () => { tracker = await startLocalTracker(Server) })
  after(async () => { await tracker.close() })
  afterEach(() => { for (const s of sockets.splice(0)) s.close() })

  it('passes an opaque `sdp` string through unchanged, both legs, and routes the answer to the offerer', async () => {
    infoHash = await topicInfoHash(`opaque-${crypto.randomUUID()}`)
    const key = await topicSealKey('opaque')
    const alice = await join()
    const bob = await join()
    alice.announce()
    await settled(alice)

    const id = offerId()
    const sealedOffer = await sealDescription(key, infoHash, 'offer', { v: 1, from: 'pod-bob', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n', candidates: ['candidate:1 1 udp 1 127.0.0.1 9 typ host'] })
    bob.announce({ offers: [{ offerId: id, sdp: sealedOffer }] })
    await alice.until(() => alice.offers.length === 1, 'the offer at alice')

    const got = alice.offers[0]
    assert.equal(got.offer.sdp, sealedOffer, 'the string is byte for byte what was sent')
    assert.equal(got.offer.type, 'offer')
    assert.equal(got.offer_id, toBinaryString(id))
    assert.equal(got.peer_id, toBinaryString(bob.peerId))
    assert.equal(got.info_hash, toBinaryString(infoHash))
    assert.equal((await openDescription(key, infoHash, 'offer', got.offer.sdp)).from, 'pod-bob')

    const sealedAnswer = await sealDescription(key, infoHash, 'answer', { v: 1, from: 'pod-alice', to: 'pod-bob', sdp: 'v=0\r\n', candidates: [] })
    alice.answer(got, sealedAnswer)
    await bob.until(() => bob.answers.length === 1, 'the answer at bob')
    assert.equal(bob.answers[0].answer.sdp, sealedAnswer)
    assert.equal(bob.answers[0].offer_id, toBinaryString(id), 'the answer names the offer it answers')
    assert.equal(bob.answers[0].peer_id, toBinaryString(alice.peerId))
    await settled(alice)
    assert.equal(alice.answers.length, 0, 'the answer went to the offerer only')
    assert.deepEqual(tracker.warnings, [])
  })

  it('does not look inside `sdp`: 48 KiB, text that is not SDP, and every code unit below 0x800 arrive as sent', async () => {
    infoHash = await topicInfoHash(`sizes-${crypto.randomUUID()}`)
    const alice = await join()
    const bob = await join()
    alice.announce()
    await settled(alice)
    const strings = [
      `${SEAL_PREFIX}${'A'.repeat(48 * 1024)}`,
      'not a session description at all',
      Array.from({ length: 0x800 }, (_, i) => String.fromCharCode(i)).join(''),
    ]
    for (const [n, sdp] of strings.entries()) {
      bob.announce({ event: n === 0 ? 'started' : 'update', offers: [{ offerId: offerId(), sdp }] })
      await alice.until(() => alice.offers.length === n + 1, `offer ${n} at alice`)
      assert.equal(alice.offers[n].offer.sdp, sdp)
    }
  })

  it('the tracker picks who gets an offer: one per other member, never the offerer', async () => {
    infoHash = await topicInfoHash(`fanout-${crypto.randomUUID()}`)
    const [alice, bob, carol] = [await join(), await join(), await join()]
    alice.announce(); bob.announce()
    await settled(alice); await settled(bob)

    carol.announce({ offers: [{ offerId: offerId(), sdp: 'first' }, { offerId: offerId(), sdp: 'second' }] })
    await alice.until(() => alice.offers.length === 1, 'an offer at alice')
    await bob.until(() => bob.offers.length === 1, 'an offer at bob')
    assert.deepEqual([alice.offers[0].offer.sdp, bob.offers[0].offer.sdp].sort(), ['first', 'second'], 'each got a different one')
    await settled(carol)
    assert.equal(carol.offers.length, 0, 'the offerer is not handed its own offer')

    // One offer, two other members: exactly one of them gets it, and the offerer has no say in which.
    carol.announce({ event: 'update', offers: [{ offerId: offerId(), sdp: 'third' }] })
    await settled(carol); await settled(alice); await settled(bob)
    assert.equal(alice.offers.length + bob.offers.length, 3)
  })

  it('an offer announced while nobody else is there is dropped: the later arrival\'s offer is the one that lands', async () => {
    infoHash = await topicInfoHash(`first-${crypto.randomUUID()}`)
    const alice = await join()
    alice.announce({ offers: [{ offerId: offerId(), sdp: 'from-alice-alone' }] })
    await settled(alice)

    const bob = await join()
    bob.announce({ offers: [{ offerId: offerId(), sdp: 'from-bob' }] })
    await alice.until(() => alice.offers.length === 1, 'bob\'s offer at alice')
    assert.equal(alice.offers[0].offer.sdp, 'from-bob')
    await settled(bob)
    assert.equal(bob.offers.length, 0, 'the tracker did not keep alice\'s earlier offer for bob')
  })

  it('members of another info hash see nothing, and `stopped` takes a member out', async () => {
    infoHash = await topicInfoHash(`stop-${crypto.randomUUID()}`)
    const [alice, bob, carol] = [await join(), await join(), await join()]
    const stranger = await join(await topicInfoHash(`other-${crypto.randomUUID()}`))
    alice.announce(); bob.announce(); stranger.announce()
    await settled(alice); await settled(bob); await settled(stranger)

    alice.stop()
    await settled(bob) // any later round trip: the tracker handles messages in the order they arrive
    carol.announce({ offers: [{ offerId: offerId(), sdp: 'one' }, { offerId: offerId(), sdp: 'two' }] })
    await bob.until(() => bob.offers.length === 1, 'an offer at bob')
    await settled(carol); await settled(stranger)
    assert.equal(alice.offers.length, 0, 'a stopped member is handed nothing')
    assert.equal(bob.offers.length, 1, 'and the second offer had nobody to go to')
    assert.equal(stranger.offers.length, 0)
  })

  it('seeder or leecher makes no difference to this tracker: an offer from left=0 reaches a member with left=0', async () => {
    infoHash = await topicInfoHash(`seed-${crypto.randomUUID()}`)
    const alice = await join()
    const bob = await join()
    alice.announce({ left: 0 })
    await settled(alice)
    bob.announce({ left: 0, offers: [{ offerId: offerId(), sdp: 'seeder-to-seeder' }] })
    await alice.until(() => alice.offers.length === 1, 'the offer at alice')
  })

  it('refuses an info hash or a peer id that is not 20 bytes, with a failure reason', async () => {
    infoHash = await topicInfoHash(`bad-${crypto.randomUUID()}`)
    const alice = await join()
    alice.raw({ action: 'announce', info_hash: 'short', peer_id: toBinaryString(alice.peerId), event: 'started', numwant: 0 })
    await alice.until(() => alice.failures.length === 1, 'a failure reason')
    assert.match(alice.failures[0]['failure reason'], /invalid info_hash/)
    alice.raw({ action: 'announce', info_hash: toBinaryString(infoHash), peer_id: 'short', event: 'started', numwant: 0 })
    await alice.until(() => alice.failures.length === 2, 'a second failure reason')
    assert.match(alice.failures[1]['failure reason'], /invalid peer_id/)
  })
})
