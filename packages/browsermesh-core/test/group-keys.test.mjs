import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import {
  GroupKeyManager,
  GroupState,
  GROUP_KEY_DISTRIBUTE,
  GROUP_KEY_ROTATE,
  GROUP_KEY_REQUEST,
  GROUP_KEY_ACK,
  supportsX25519,
  probeX25519Support,
  _resetX25519Probe,
  generateEncryptionKeyPair,
  wrapKeyForMember,
  unwrapKeyForMember,
} from '../src/group-keys.mjs'

// ---------------------------------------------------------------------------
// Wire constants
// ---------------------------------------------------------------------------

describe('Wire constants', () => {
  it('GROUP_KEY_DISTRIBUTE is 0x80', () => {
    assert.equal(GROUP_KEY_DISTRIBUTE, 0x80)
  })
  it('GROUP_KEY_ROTATE is 0x81', () => {
    assert.equal(GROUP_KEY_ROTATE, 0x81)
  })
  it('GROUP_KEY_REQUEST is 0x82', () => {
    assert.equal(GROUP_KEY_REQUEST, 0x82)
  })
  it('GROUP_KEY_ACK is 0x83', () => {
    assert.equal(GROUP_KEY_ACK, 0x83)
  })
})

// ---------------------------------------------------------------------------
// GroupState
// ---------------------------------------------------------------------------

describe('GroupState', () => {
  it('stores epoch, key, members, and createdAt', () => {
    const gs = new GroupState({ epoch: 0, key: null, members: ['a', 'b'] })
    assert.equal(gs.epoch, 0)
    assert.equal(gs.key, null)
    assert.deepEqual(gs.members, ['a', 'b'])
    assert.equal(gs.memberCount, 2)
    assert.equal(typeof gs.createdAt, 'number')
  })

  it('accepts a custom createdAt', () => {
    const gs = new GroupState({ epoch: 1, key: null, members: ['x'], createdAt: 12345 })
    assert.equal(gs.createdAt, 12345)
  })

  it('throws on negative epoch', () => {
    assert.throws(() => new GroupState({ epoch: -1, key: null, members: [] }), /non-negative/)
  })

  it('throws on non-number epoch', () => {
    assert.throws(() => new GroupState({ epoch: 'bad', key: null, members: [] }), /non-negative/)
  })

  describe('hasMember', () => {
    it('returns true for a present member', () => {
      const gs = new GroupState({ epoch: 0, key: null, members: ['a', 'b'] })
      assert.equal(gs.hasMember('a'), true)
    })
    it('returns false for an absent member', () => {
      const gs = new GroupState({ epoch: 0, key: null, members: ['a'] })
      assert.equal(gs.hasMember('z'), false)
    })
  })

  describe('toJSON', () => {
    it('returns epoch, members, and createdAt without key', () => {
      const gs = new GroupState({ epoch: 3, key: null, members: ['a', 'b'], createdAt: 999 })
      const json = gs.toJSON()
      assert.deepEqual(json, { epoch: 3, members: ['a', 'b'], createdAt: 999 })
      assert.equal(json.key, undefined)
    })
  })
})

// ---------------------------------------------------------------------------
// GroupKeyManager
// ---------------------------------------------------------------------------

describe('GroupKeyManager', () => {
  let mgr

  beforeEach(() => {
    mgr = new GroupKeyManager({ localPodId: 'pod-local', groupId: 'group-1' })
  })

  it('exposes localPodId and groupId', () => {
    assert.equal(mgr.localPodId, 'pod-local')
    assert.equal(mgr.groupId, 'group-1')
  })

  it('starts with currentEpoch -1 and epochCount 0', () => {
    assert.equal(mgr.currentEpoch, -1)
    assert.equal(mgr.epochCount, 0)
  })

  it('getCurrentState returns null before init', () => {
    assert.equal(mgr.getCurrentState(), null)
  })

  it('throws if localPodId is missing', () => {
    assert.throws(() => new GroupKeyManager({ localPodId: '', groupId: 'g' }), /localPodId/)
  })

  it('throws if groupId is missing', () => {
    assert.throws(() => new GroupKeyManager({ localPodId: 'p', groupId: '' }), /groupId/)
  })

  // -----------------------------------------------------------------------
  // initGroup
  // -----------------------------------------------------------------------

  describe('initGroup', () => {
    it('creates epoch 0 with all members including localPodId', async () => {
      const state = await mgr.initGroup(['pod-a', 'pod-b'])
      assert.equal(state.epoch, 0)
      assert.equal(mgr.currentEpoch, 0)
      assert.equal(mgr.epochCount, 1)
      assert.ok(state.hasMember('pod-local'))
      assert.ok(state.hasMember('pod-a'))
      assert.ok(state.hasMember('pod-b'))
      assert.ok(state.key !== null)
    })

    it('auto-adds localPodId even if not in member list', async () => {
      const state = await mgr.initGroup(['pod-x'])
      assert.ok(state.hasMember('pod-local'))
      assert.ok(state.hasMember('pod-x'))
    })

    it('throws on empty members array', async () => {
      await assert.rejects(() => mgr.initGroup([]), /non-empty/)
    })

    it('throws on non-array members', async () => {
      await assert.rejects(() => mgr.initGroup('bad'), /non-empty/)
    })
  })

  // -----------------------------------------------------------------------
  // rotate
  // -----------------------------------------------------------------------

  describe('rotate', () => {
    it('advances epoch', async () => {
      await mgr.initGroup(['pod-a'])
      const rotated = await mgr.rotate()
      assert.equal(rotated.epoch, 1)
      assert.equal(mgr.currentEpoch, 1)
      assert.equal(mgr.epochCount, 2)
    })

    it('keeps same members when no newMembers passed', async () => {
      await mgr.initGroup(['pod-a', 'pod-b'])
      const rotated = await mgr.rotate()
      assert.ok(rotated.hasMember('pod-a'))
      assert.ok(rotated.hasMember('pod-b'))
      assert.ok(rotated.hasMember('pod-local'))
    })

    it('uses newMembers when passed', async () => {
      await mgr.initGroup(['pod-a'])
      const rotated = await mgr.rotate(['pod-z'])
      assert.ok(rotated.hasMember('pod-z'))
      assert.equal(rotated.hasMember('pod-a'), false)
    })

    // ---------------------------------------------------------------------
    // adopt-path: rotate(newMembers, { epoch, key })
    // ---------------------------------------------------------------------

    it('self-generates a key when the options argument is omitted (unchanged default)', async () => {
      await mgr.initGroup(['pod-a'])
      const before = mgr.getEpochState(0).key
      const rotated = await mgr.rotate()
      assert.equal(rotated.epoch, 1)
      assert.notEqual(rotated.key, before)
      assert.ok(rotated.key instanceof CryptoKey)
    })

    it('self-generates a key when options is an empty object (unchanged default)', async () => {
      await mgr.initGroup(['pod-a'])
      const rotated = await mgr.rotate(['pod-a'], {})
      assert.equal(rotated.epoch, 1)
      assert.ok(rotated.key instanceof CryptoKey)
    })

    it('throws if only epoch is given without key', async () => {
      await mgr.initGroup(['pod-a'])
      await assert.rejects(() => mgr.rotate(['pod-a'], { epoch: 5 }), /epoch and key must be provided together/)
    })

    it('throws if only key is given without epoch', async () => {
      await mgr.initGroup(['pod-a'])
      const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
      await assert.rejects(() => mgr.rotate(['pod-a'], { key }), /epoch and key must be provided together/)
    })

    it('throws if key is not a CryptoKey (e.g. raw exported bytes)', async () => {
      await mgr.initGroup(['pod-a'])
      const notAKey = new Uint8Array(32)
      await assert.rejects(() => mgr.rotate(['pod-a'], { epoch: 5, key: notAKey }), /must be a CryptoKey/)
    })

    it('adopts the exact explicit key and epoch instead of generating one', async () => {
      await mgr.initGroup(['pod-a'])
      const explicitKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
      const rotated = await mgr.rotate(['pod-a', 'pod-b'], { epoch: 7, key: explicitKey })
      assert.equal(rotated.epoch, 7)
      assert.equal(mgr.currentEpoch, 7)
      assert.equal(rotated.key, explicitKey) // the SAME key object, not a freshly generated one
      assert.ok(rotated.hasMember('pod-b'))
    })

    it('proof: two independent managers given the SAME explicit key via the adopt-path can decrypt each other\'s traffic', async () => {
      // This is the actual correctness property the PBFT-follows-consensus
      // design depends on: agreement on epoch+membership alone is useless
      // unless every adopter ends up holding the literal same key object's
      // underlying key material. Simulates the intended flow: exactly one
      // designated party generates the key; every party (including the
      // generator) installs it via the adopt-path, keyed by the
      // consensus-agreed epoch number, and all can freely decrypt each
      // other's ciphertext.
      const leaderMgr = new GroupKeyManager({ localPodId: 'leader', groupId: 'group-1' })
      const followerMgr = new GroupKeyManager({ localPodId: 'follower', groupId: 'group-1' })

      await leaderMgr.initGroup(['follower'])
      await followerMgr.initGroup(['leader'])

      // The leader generates the one true key for the agreed epoch, out of
      // band from any consensus payload (e.g. it's about to be distributed
      // via wrapKeyForMember/broadcastDistribute separately).
      const agreedEpoch = 42
      const agreedKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
      const members = ['leader', 'follower']

      // Both parties adopt the SAME key+epoch via the new adopt-path,
      // rather than each independently self-generating via plain rotate().
      await leaderMgr.rotate(members, { epoch: agreedEpoch, key: agreedKey })
      await followerMgr.rotate(members, { epoch: agreedEpoch, key: agreedKey })

      assert.equal(leaderMgr.currentEpoch, agreedEpoch)
      assert.equal(followerMgr.currentEpoch, agreedEpoch)

      // Genuine cross-instance proof: encrypt on one, decrypt on the other,
      // in both directions — not merely "the method didn't throw".
      const msgFromLeader = new TextEncoder().encode('hello from leader')
      const enc1 = await leaderMgr.encrypt(msgFromLeader)
      const dec1 = await followerMgr.decrypt(enc1.ciphertext, enc1.iv, enc1.epoch)
      assert.deepEqual(dec1, msgFromLeader)

      const msgFromFollower = new TextEncoder().encode('hello from follower')
      const enc2 = await followerMgr.encrypt(msgFromFollower)
      const dec2 = await leaderMgr.decrypt(enc2.ciphertext, enc2.iv, enc2.epoch)
      assert.deepEqual(dec2, msgFromFollower)
    })
  })

  // -----------------------------------------------------------------------
  // removeMember — forward secrecy
  // -----------------------------------------------------------------------

  describe('removeMember', () => {
    it('rotates and excludes the removed member', async () => {
      await mgr.initGroup(['pod-a', 'pod-b'])
      const state = await mgr.removeMember('pod-a')
      assert.equal(state.hasMember('pod-a'), false)
      assert.ok(state.hasMember('pod-b'))
      assert.ok(state.hasMember('pod-local'))
      assert.equal(state.epoch, 1)
    })

    it('throws if pod is not a member', async () => {
      await mgr.initGroup(['pod-a'])
      await assert.rejects(() => mgr.removeMember('pod-nope'), /not a member/)
    })

    it('throws if no active group state', async () => {
      await assert.rejects(() => mgr.removeMember('pod-a'), /No active group state/)
    })

    it('throws when removing the last member', async () => {
      // localPodId is auto-added, so init with just localPodId
      await mgr.initGroup(['pod-local'])
      // Only pod-local is a member; removing it should fail
      await assert.rejects(() => mgr.removeMember('pod-local'), /last member/)
    })
  })

  // -----------------------------------------------------------------------
  // addMember
  // -----------------------------------------------------------------------

  describe('addMember', () => {
    it('rotates and includes the new member', async () => {
      await mgr.initGroup(['pod-a'])
      const state = await mgr.addMember('pod-new')
      assert.ok(state.hasMember('pod-new'))
      assert.ok(state.hasMember('pod-a'))
      assert.ok(state.hasMember('pod-local'))
      assert.equal(state.epoch, 1)
    })

    it('throws if pod is already a member', async () => {
      await mgr.initGroup(['pod-a'])
      await assert.rejects(() => mgr.addMember('pod-a'), /already a member/)
    })

    it('throws if no active group state', async () => {
      await assert.rejects(() => mgr.addMember('pod-a'), /No active group state/)
    })
  })

  // -----------------------------------------------------------------------
  // encrypt / decrypt round-trip
  // -----------------------------------------------------------------------

  describe('encrypt / decrypt', () => {
    it('round-trips successfully', async () => {
      await mgr.initGroup(['pod-a'])
      const plaintext = new TextEncoder().encode('hello mesh')
      const { ciphertext, iv, epoch } = await mgr.encrypt(plaintext)
      assert.ok(ciphertext instanceof Uint8Array)
      assert.ok(iv instanceof Uint8Array)
      assert.equal(iv.length, 12)
      assert.equal(epoch, 0)

      const decrypted = await mgr.decrypt(ciphertext, iv, epoch)
      assert.deepEqual(decrypted, plaintext)
    })

    it('throws on encrypt with no active key', async () => {
      await assert.rejects(() => mgr.encrypt(new Uint8Array([1])), /No active group key/)
    })

    it('throws on decrypt with wrong epoch', async () => {
      await mgr.initGroup(['pod-a'])
      const plaintext = new TextEncoder().encode('test')
      const { ciphertext, iv } = await mgr.encrypt(plaintext)
      await assert.rejects(() => mgr.decrypt(ciphertext, iv, 999), /No key for epoch 999/)
    })

    // #191: opt-in size-bucket padding so a relay sees buckets, not lengths.
    describe('padding (#191)', () => {
      const sizes = [3, 17, 90, 140, 200, 240, 300, 900, 2000, 5000]
      const msg = (n) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) & 0xff)

      it('negative control: padding off leaks every distinct plaintext length', async () => {
        await mgr.initGroup(['pod-a'])
        const lengths = []
        for (const n of sizes) lengths.push((await mgr.encrypt(msg(n))).ciphertext.length)
        assert.equal(new Set(lengths).size, sizes.length)
        assert.deepEqual(lengths, sizes.map((n) => n + 16))
      })

      it('padding on yields only bucket-sized ciphertexts and round-trips', async () => {
        await mgr.initGroup(['pod-a'])
        const buckets = new Set()
        for (const n of sizes) {
          const { ciphertext, iv, epoch } = await mgr.encrypt(msg(n), { padding: true })
          buckets.add(ciphertext.length - 16)
          assert.deepEqual(await mgr.decrypt(ciphertext, iv, epoch, { padding: true }), msg(n))
        }
        assert.deepEqual([...buckets].sort((a, b) => a - b), [256, 1024, 4096, 16384])
      })

      it('custom buckets are honoured', async () => {
        await mgr.initGroup(['pod-a'])
        const opts = { padding: { buckets: [128, 512] } }
        const a = await mgr.encrypt(msg(5), opts)
        const b = await mgr.encrypt(msg(200), opts)
        assert.equal(a.ciphertext.length, 128 + 16)
        assert.equal(b.ciphertext.length, 512 + 16)
        assert.deepEqual(await mgr.decrypt(b.ciphertext, b.iv, b.epoch, opts), msg(200))
      })

      it('constructor default applies to encrypt and decrypt, and a call can opt out', async () => {
        const padded = new GroupKeyManager({ localPodId: 'pod-local', groupId: 'g', padding: true })
        await padded.initGroup(['pod-a'])
        const sealed = await padded.encrypt(msg(10))
        assert.equal(sealed.ciphertext.length, 256 + 16)
        assert.deepEqual(await padded.decrypt(sealed.ciphertext, sealed.iv, sealed.epoch), msg(10))
        const plain = await padded.encrypt(msg(10), { padding: false })
        assert.equal(plain.ciphertext.length, 10 + 16)
      })

      it('the padding is inside the seal: a padded and an unpadded sender never mismatch silently', async () => {
        await mgr.initGroup(['pod-a'])
        const sealed = await mgr.encrypt(msg(10), { padding: true })
        // Receiver that forgot to unpad gets the padded bytes, not the message.
        const raw = await mgr.decrypt(sealed.ciphertext, sealed.iv, sealed.epoch)
        assert.equal(raw.length, 256)
      })

      it('rejects a malformed padding option', async () => {
        await mgr.initGroup(['pod-a'])
        await assert.rejects(() => mgr.encrypt(msg(1), { padding: 'yes' }), TypeError)
      })
    })
  })

  // -----------------------------------------------------------------------
  // acceptEpoch
  // -----------------------------------------------------------------------

  describe('acceptEpoch', () => {
    it('stores an external epoch and advances currentEpoch', async () => {
      const key = await crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        true,
        ['encrypt', 'decrypt'],
      )
      mgr.acceptEpoch(5, key, ['pod-local', 'pod-remote'])
      assert.equal(mgr.currentEpoch, 5)
      assert.equal(mgr.epochCount, 1)

      const state = mgr.getEpochState(5)
      assert.ok(state)
      assert.equal(state.epoch, 5)
      assert.ok(state.hasMember('pod-local'))
    })

    it('does not overwrite an existing epoch', async () => {
      await mgr.initGroup(['pod-a'])
      const originalState = mgr.getEpochState(0)
      const key = await crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        true,
        ['encrypt', 'decrypt'],
      )
      mgr.acceptEpoch(0, key, ['other'])
      assert.equal(mgr.getEpochState(0), originalState)
    })

    it('does not regress currentEpoch for lower epoch numbers', async () => {
      await mgr.initGroup(['pod-a'])
      await mgr.rotate()
      assert.equal(mgr.currentEpoch, 1)

      const key = await crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        true,
        ['encrypt', 'decrypt'],
      )
      mgr.acceptEpoch(0, key, ['pod-local']) // lower epoch — already exists, skipped
      assert.equal(mgr.currentEpoch, 1)
    })
  })

  // -----------------------------------------------------------------------
  // wireTransport
  // -----------------------------------------------------------------------

  describe('wireTransport', () => {
    it('throws if arguments are not functions', () => {
      assert.throws(() => mgr.wireTransport('bad', () => {}), /must be functions/)
      assert.throws(() => mgr.wireTransport(() => {}, null), /must be functions/)
    })

    it('accepts valid functions', () => {
      assert.doesNotThrow(() => mgr.wireTransport(() => {}, () => {}))
    })
  })

  // -----------------------------------------------------------------------
  // Broadcast methods — no-ops before wireTransport
  // -----------------------------------------------------------------------

  describe('broadcast methods before wireTransport', () => {
    it('broadcastDistribute is a no-op', async () => {
      await mgr.initGroup(['pod-a'])
      assert.doesNotThrow(() => mgr.broadcastDistribute())
    })
    it('broadcastRotation is a no-op', async () => {
      await mgr.initGroup(['pod-a'])
      assert.doesNotThrow(() => mgr.broadcastRotation())
    })
    it('broadcastRequest is a no-op', () => {
      assert.doesNotThrow(() => mgr.broadcastRequest())
    })
    it('broadcastAck is a no-op', () => {
      assert.doesNotThrow(() => mgr.broadcastAck(0))
    })
  })

  // -----------------------------------------------------------------------
  // Broadcast methods — send correct wire types
  // -----------------------------------------------------------------------

  describe('broadcast methods after wireTransport', () => {
    let sent

    beforeEach(async () => {
      sent = []
      mgr.wireTransport(
        (wireType, payload) => sent.push({ wireType, payload }),
        (_wireType, _handler) => {},
      )
      await mgr.initGroup(['pod-a'])
    })

    it('broadcastDistribute sends GROUP_KEY_DISTRIBUTE', () => {
      mgr.broadcastDistribute()
      assert.equal(sent.length, 1)
      assert.equal(sent[0].wireType, GROUP_KEY_DISTRIBUTE)
      assert.equal(sent[0].payload.groupId, 'group-1')
      assert.equal(sent[0].payload.epoch, 0)
      assert.ok(Array.isArray(sent[0].payload.members))
    })

    it('broadcastRotation sends GROUP_KEY_ROTATE', () => {
      mgr.broadcastRotation()
      assert.equal(sent.length, 1)
      assert.equal(sent[0].wireType, GROUP_KEY_ROTATE)
      assert.equal(sent[0].payload.groupId, 'group-1')
      assert.equal(sent[0].payload.epoch, 0)
    })

    it('broadcastRequest sends GROUP_KEY_REQUEST', () => {
      mgr.broadcastRequest()
      assert.equal(sent.length, 1)
      assert.equal(sent[0].wireType, GROUP_KEY_REQUEST)
      assert.equal(sent[0].payload.groupId, 'group-1')
    })

    it('broadcastAck sends GROUP_KEY_ACK with epoch and podId', () => {
      mgr.broadcastAck(7)
      assert.equal(sent.length, 1)
      assert.equal(sent[0].wireType, GROUP_KEY_ACK)
      assert.equal(sent[0].payload.epoch, 7)
      assert.equal(sent[0].payload.podId, 'pod-local')
      assert.equal(sent[0].payload.groupId, 'group-1')
    })
  })

  // -----------------------------------------------------------------------
  // maxEpochHistory pruning
  // -----------------------------------------------------------------------

  describe('maxEpochHistory pruning', () => {
    it('prunes old epochs when history exceeds max', async () => {
      const small = new GroupKeyManager({
        localPodId: 'pod-local',
        groupId: 'group-1',
        maxEpochHistory: 3,
      })
      await small.initGroup(['pod-a'])        // epoch 0
      await small.rotate()                     // epoch 1
      await small.rotate()                     // epoch 2
      assert.equal(small.epochCount, 3)

      await small.rotate()                     // epoch 3 — triggers prune
      assert.equal(small.epochCount, 3)
      assert.equal(small.getEpochState(0), null)  // pruned
      assert.ok(small.getEpochState(1))
      assert.ok(small.getEpochState(2))
      assert.ok(small.getEpochState(3))
    })
  })
})

// ---------------------------------------------------------------------------
// Per-member envelope encryption (X25519 ECDH + AES-GCM key wrap)
// ---------------------------------------------------------------------------

/**
 * Replace globalThis.crypto for a test. It is a getter-only property in Node,
 * so it has to be redefined rather than assigned. Returns a restore function.
 */
function stubGlobalCrypto(replacement) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  Object.defineProperty(globalThis, 'crypto', { value: replacement, configurable: true, writable: true })
  return () => Object.defineProperty(globalThis, 'crypto', original)
}

/** WebCrypto that refuses the first `refused` keys with an error of this name. */
function refusing(refused, name = 'OperationError') {
  const fake = { asked: 0 }
  const subtle = new Proxy(crypto.subtle, {
    get(target, key) {
      if (key !== 'generateKey') return target[key].bind(target)
      return async (...args) => {
        fake.asked += 1
        if (fake.asked <= refused) throw new DOMException('refused', name)
        return target.generateKey(...args)
      }
    },
  })
  fake.restore = stubGlobalCrypto({ subtle, getRandomValues: crypto.getRandomValues.bind(crypto) })
  return fake
}

describe('supportsX25519 / probeX25519Support', () => {
  it('probe returns true in Node (WebCrypto X25519 support)', async () => {
    _resetX25519Probe()
    assert.equal(await probeX25519Support(), true)
    assert.equal(supportsX25519(), true, 'sync form should read the cached probe')
  })

  it('reports false when WebCrypto has no X25519, not merely no crypto.subtle', async () => {
    // The bug this replaces: the old check was `!!crypto.subtle`, which has
    // been true in every browser since ~2015, so the metadata-only fallback
    // could never fire on the browsers it was written for.
    _resetX25519Probe()
    const restore = stubGlobalCrypto({
      // a WebCrypto that exists but implements nothing
      subtle: { generateKey: async () => { throw new Error('NotSupportedError') } },
    })
    try {
      assert.equal(await probeX25519Support(), false)
      assert.equal(supportsX25519(), false)
    } finally {
      restore()
      _resetX25519Probe()
      await probeX25519Support()
    }
  })

  it('reports false when crypto.subtle is absent entirely', async () => {
    _resetX25519Probe()
    const restore = stubGlobalCrypto({})
    try {
      assert.equal(await probeX25519Support(), false)
    } finally {
      restore()
      _resetX25519Probe()
      await probeX25519Support()
    }
  })

  it('probes at most once', async () => {
    _resetX25519Probe()
    const a = probeX25519Support()
    const b = probeX25519Support()
    assert.equal(a, b, 'the in-flight probe should be shared, not re-run')
    await a
  })

  it('tries again when a key is refused', async (t) => {
    _resetX25519Probe()
    const fake = refusing(4)
    t.after(() => { fake.restore(); _resetX25519Probe() })
    assert.equal(await probeX25519Support(), true)
    assert.equal(supportsX25519(), true)
    assert.equal(fake.asked, 5)
  })

  it('does not keep a false that comes only from refused keys', async (t) => {
    _resetX25519Probe()
    const fake = refusing(5)
    t.after(() => { fake.restore(); _resetX25519Probe() })
    assert.equal(await probeX25519Support(), false)
    assert.equal(fake.asked, 5)
    assert.equal(await probeX25519Support(), true)
    assert.equal(supportsX25519(), true)
  })

  it('asks once when the algorithm is not supported, and keeps the answer', async (t) => {
    _resetX25519Probe()
    const fake = refusing(1, 'NotSupportedError')
    t.after(() => { fake.restore(); _resetX25519Probe() })
    assert.equal(await probeX25519Support(), false)
    assert.equal(await probeX25519Support(), false)
    assert.equal(supportsX25519(), false)
    assert.equal(fake.asked, 1)
  })

  it('generateEncryptionKeyPair tries again when a key is refused', async (t) => {
    const fake = refusing(4)
    t.after(() => fake.restore())
    assert.equal((await generateEncryptionKeyPair()).publicKey.algorithm.name, 'X25519')
    assert.equal(fake.asked, 5)
  })
})

describe('wrapKeyForMember / unwrapKeyForMember', () => {
  it('round-trips an AES-GCM key through ECDH wrap/unwrap', async () => {
    const epochKey = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt'],
    )
    const recipient = await generateEncryptionKeyPair()

    const envelope = await wrapKeyForMember(epochKey, recipient.publicKey)
    assert.equal(typeof envelope.ephemeralPublicKey, 'string')
    assert.equal(typeof envelope.wrappedKey, 'string')
    assert.equal(typeof envelope.iv, 'string')

    const unwrapped = await unwrapKeyForMember(envelope, recipient.privateKey)

    // Verify the unwrapped key is functionally identical: encrypt with the
    // original, decrypt with the unwrapped copy.
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const plaintext = new TextEncoder().encode('envelope round-trip')
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, epochKey, plaintext)
    const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, unwrapped, ciphertext)
    assert.deepEqual(new Uint8Array(decrypted), plaintext)
  })

  it('fails to unwrap with the wrong recipient private key', async () => {
    const epochKey = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt'],
    )
    const recipient = await generateEncryptionKeyPair()
    const attacker = await generateEncryptionKeyPair()

    const envelope = await wrapKeyForMember(epochKey, recipient.publicKey)
    await assert.rejects(() => unwrapKeyForMember(envelope, attacker.privateKey))
  })
})

// Polls until `check()` returns truthy or times out — the inbound
// GROUP_KEY_DISTRIBUTE handler unwraps envelopes via real WebCrypto ops
// asynchronously (not just a microtask), so a single setTimeout(0) tick can
// be insufficient under concurrent test-runner load.
async function waitFor(check, { timeoutMs = 500, intervalMs = 5 } = {}) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (check()) return true
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  return check()
}

describe('GroupKeyManager envelope encryption', () => {
  describe('initEncryption / getPublicKeyRaw', () => {
    it('generates a keypair and exposes the public key as base64', async () => {
      const mgr = new GroupKeyManager({ localPodId: 'pod-local', groupId: 'g' })
      const pub = await mgr.initEncryption()
      assert.equal(typeof pub, 'string')
      assert.equal(pub, await mgr.getPublicKeyRaw())
    })

    it('getPublicKeyRaw returns null before initEncryption', async () => {
      const mgr = new GroupKeyManager({ localPodId: 'pod-local', groupId: 'g' })
      assert.equal(await mgr.getPublicKeyRaw(), null)
    })
  })

  describe('setMemberPublicKey / hasMemberPublicKey', () => {
    it('registers a member public key from a base64 string', async () => {
      const mgr = new GroupKeyManager({ localPodId: 'pod-local', groupId: 'g' })
      const other = new GroupKeyManager({ localPodId: 'pod-remote', groupId: 'g' })
      const otherPub = await other.initEncryption()

      assert.equal(mgr.hasMemberPublicKey('pod-remote'), false)
      await mgr.setMemberPublicKey('pod-remote', otherPub)
      assert.equal(mgr.hasMemberPublicKey('pod-remote'), true)
    })
  })

  describe('end-to-end envelope distribution', () => {
    // Wires two managers to a shared in-memory bus so broadcastDistribute()
    // on one delivers a real per-member envelope to the other's
    // GROUP_KEY_DISTRIBUTE handler.
    function makeBus() {
      const handlers = new Map()
      return {
        broadcastFn: (wireType, payload) => {
          for (const [type, handler] of handlers) {
            if (type === wireType) handler(payload, 'sender')
          }
        },
        subscribeFn: (wireType, handler) => handlers.set(wireType, handler),
      }
    }

    it('delivers an encrypted epoch key that the recipient can decrypt', async () => {
      const alice = new GroupKeyManager({ localPodId: 'alice', groupId: 'g' })
      const bob = new GroupKeyManager({ localPodId: 'bob', groupId: 'g' })

      const alicePub = await alice.initEncryption()
      const bobPub = await bob.initEncryption()
      await alice.setMemberPublicKey('bob', bobPub)
      await bob.setMemberPublicKey('alice', alicePub)

      const aliceBus = makeBus()
      alice.wireTransport(aliceBus.broadcastFn, aliceBus.subscribeFn)
      // Bob only needs to receive; wire his inbound handler onto Alice's bus.
      bob.wireTransport(() => {}, aliceBus.subscribeFn)

      await alice.initGroup(['bob'])
      await alice.broadcastDistribute()

      // The unwrap chain runs real WebCrypto ops asynchronously — poll
      // for completion instead of assuming a single tick suffices.
      await waitFor(() => bob.currentEpoch === 0)

      assert.equal(bob.currentEpoch, 0)
      const bobState = bob.getEpochState(0)
      assert.ok(bobState)
      assert.ok(bobState.hasMember('alice'))
      assert.ok(bobState.hasMember('bob'))

      const plaintext = new TextEncoder().encode('secret group message')
      const { ciphertext, iv, epoch } = await alice.encrypt(plaintext)
      const decrypted = await bob.decrypt(ciphertext, iv, epoch)
      assert.deepEqual(decrypted, plaintext)
    })

    it('falls back to metadata-only and warns once when no member public key is known', async () => {
      const logs = []
      const alice = new GroupKeyManager({ localPodId: 'alice', groupId: 'g', onLog: msg => logs.push(msg) })
      await alice.initEncryption()
      // No setMemberPublicKey call for 'bob' — envelope cannot be built.

      let sent = null
      alice.wireTransport((wireType, payload) => { sent = { wireType, payload } }, () => {})
      await alice.initGroup(['bob'])
      await alice.broadcastDistribute()

      assert.equal(sent.wireType, GROUP_KEY_DISTRIBUTE)
      assert.equal(sent.payload.envelopes, undefined)
      assert.equal(logs.length, 1)
      assert.match(logs[0], /no member public keys registered/)

      // Warns only once across repeated calls.
      await alice.broadcastDistribute()
      assert.equal(logs.length, 1)
    })

    it('falls back to metadata-only and warns when local encryption key is not initialized', async () => {
      const logs = []
      const alice = new GroupKeyManager({ localPodId: 'alice', groupId: 'g', onLog: msg => logs.push(msg) })
      // No initEncryption() call at all.

      let sent = null
      alice.wireTransport((wireType, payload) => { sent = { wireType, payload } }, () => {})
      await alice.initGroup(['bob'])
      await alice.broadcastDistribute()

      assert.equal(sent.payload.envelopes, undefined)
      assert.equal(logs.length, 1)
      assert.match(logs[0], /X25519 unsupported or local encryption key not initialized/)
    })

    it('logs a warning when receiving an envelope without a locally initialized key', async () => {
      const alice = new GroupKeyManager({ localPodId: 'alice', groupId: 'g' })
      const bobLogs = []
      const bob = new GroupKeyManager({ localPodId: 'bob', groupId: 'g', onLog: msg => bobLogs.push(msg) })

      const alicePub = await alice.initEncryption()
      // Bob never calls initEncryption(), but Alice still knows Bob's... well,
      // Bob has no public key to hand Alice, so simulate a stale registration
      // by reusing alice's own key as a stand-in recipient key from Alice's
      // point of view (Alice thinks she has a key for Bob).
      await alice.setMemberPublicKey('bob', alicePub)

      const bus = { handlers: new Map() }
      bus.broadcastFn = (wireType, payload) => {
        const h = bus.handlers.get(wireType)
        if (h) h(payload, 'alice')
      }
      bus.subscribeFn = (wireType, handler) => bus.handlers.set(wireType, handler)

      alice.wireTransport(bus.broadcastFn, bus.subscribeFn)
      bob.wireTransport(() => {}, bus.subscribeFn)

      await alice.initGroup(['bob'])
      await alice.broadcastDistribute()
      await waitFor(() => bobLogs.length > 0)

      assert.equal(bobLogs.length, 1)
      assert.match(bobLogs[0], /local encryption key is not initialized/)
      assert.equal(bob.currentEpoch, -1) // never accepted the epoch
    })

    it('ignores a GROUP_KEY_DISTRIBUTE for a different groupId', async () => {
      const mgr = new GroupKeyManager({ localPodId: 'pod-local', groupId: 'g1' })
      let handler
      mgr.wireTransport(() => {}, (wireType, h) => { if (wireType === GROUP_KEY_DISTRIBUTE) handler = h })

      assert.doesNotThrow(() => {
        handler({ groupId: 'g2', epoch: 0, members: ['pod-local'], envelopes: { 'pod-local': {} } }, 'someone')
      })
      assert.equal(mgr.currentEpoch, -1)
    })
  })
})
