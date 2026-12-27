import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeBase64url,
  decodeBase64url,
  derivePodId,
  PodIdentity,
  supportsEd25519,
  probeEd25519Support,
  _resetEd25519Probe,
} from '../src/identity.mjs';

/**
 * Replace globalThis.crypto for a test. It is a getter-only property in Node,
 * so it has to be redefined rather than assigned. Returns a restore function.
 */
function stubGlobalCrypto(replacement) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { value: replacement, configurable: true, writable: true });
  return () => Object.defineProperty(globalThis, 'crypto', original);
}

/** WebCrypto that refuses the first `refused` keys with an error of this name. */
function refusing(refused, name = 'OperationError') {
  const fake = { asked: 0 };
  const subtle = new Proxy(crypto.subtle, {
    get(target, key) {
      if (key !== 'generateKey') return target[key].bind(target);
      return async (...args) => {
        fake.asked += 1;
        if (fake.asked <= refused) throw new DOMException('refused', name);
        return target.generateKey(...args);
      };
    },
  });
  fake.restore = stubGlobalCrypto({ subtle, getRandomValues: crypto.getRandomValues.bind(crypto) });
  return fake;
}

describe('Ed25519 support probe', () => {
  it('reports true where WebCrypto really implements Ed25519', async () => {
    _resetEd25519Probe();
    assert.equal(await probeEd25519Support(), true);
    assert.equal(supportsEd25519(), true, 'sync form should read the cached probe');
  });

  it('reports false when WebCrypto exists but Ed25519 does not', async () => {
    // The iOS 16 / Chromium <137 case. crypto.subtle is present; the
    // algorithm is not.
    _resetEd25519Probe();
    const restore = stubGlobalCrypto({
      subtle: { generateKey: async () => { throw new Error('NotSupportedError'); } },
    });
    try {
      assert.equal(await probeEd25519Support(), false);
      assert.equal(supportsEd25519(), false);
    } finally {
      restore();
      _resetEd25519Probe();
      await probeEd25519Support();
    }
  });

  it('PodIdentity.generate names the requirement instead of throwing NotSupportedError', async () => {
    const restore = stubGlobalCrypto({
      subtle: { generateKey: async () => { throw new Error('NotSupportedError'); } },
    });
    try {
      await assert.rejects(
        () => PodIdentity.generate(),
        /Safari 17\+ or Chromium 137\+/,
      );
    } finally {
      restore();
    }
  });

  it('probes at most once', async () => {
    _resetEd25519Probe();
    const a = probeEd25519Support();
    const b = probeEd25519Support();
    assert.equal(a, b, 'the in-flight probe should be shared, not re-run');
    await a;
  });

  it('tries again when a key is refused', async (t) => {
    _resetEd25519Probe();
    const fake = refusing(4);
    t.after(() => { fake.restore(); _resetEd25519Probe(); });
    assert.equal(await probeEd25519Support(), true);
    assert.equal(supportsEd25519(), true);
    assert.equal(fake.asked, 5);
  });

  it('does not keep a false that comes only from refused keys', async (t) => {
    _resetEd25519Probe();
    const fake = refusing(5);
    t.after(() => { fake.restore(); _resetEd25519Probe(); });
    assert.equal(await probeEd25519Support(), false);
    assert.equal(fake.asked, 5);
    assert.equal(await probeEd25519Support(), true);
    assert.equal(supportsEd25519(), true);
  });

  it('asks once when the algorithm is not supported, and keeps the answer', async (t) => {
    _resetEd25519Probe();
    const fake = refusing(1, 'NotSupportedError');
    t.after(() => { fake.restore(); _resetEd25519Probe(); });
    assert.equal(await probeEd25519Support(), false);
    assert.equal(await probeEd25519Support(), false);
    assert.equal(supportsEd25519(), false);
    assert.equal(fake.asked, 1);
  });

  it('PodIdentity.generate tries again when a key is refused, and keeps the cause when all are', async (t) => {
    const fake = refusing(4);
    t.after(() => fake.restore());
    assert.ok((await PodIdentity.generate()).podId);
    assert.equal(fake.asked, 5);
    fake.restore();
    const none = refusing(Infinity);
    t.after(() => none.restore());
    await assert.rejects(PodIdentity.generate(), (err) => err.cause.name === 'OperationError' && /refused/.test(err.message));
    assert.equal(none.asked, 5);
    none.restore();
    const lacking = refusing(Infinity, 'NotSupportedError');
    t.after(() => lacking.restore());
    await assert.rejects(PodIdentity.generate(), (err) => err.cause.name === 'NotSupportedError');
    assert.equal(lacking.asked, 1);
  });
});

describe('encodeBase64url', () => {
  it('encodes empty bytes', () => {
    assert.equal(encodeBase64url(new Uint8Array([])), '');
  });

  it('encodes single byte', () => {
    const result = encodeBase64url(new Uint8Array([0]));
    assert.equal(result, 'AA');
  });

  it('encodes known values', () => {
    // "Hello" in bytes
    const bytes = new TextEncoder().encode('Hello');
    const result = encodeBase64url(bytes);
    assert.equal(result, 'SGVsbG8');
  });

  it('replaces + with - and / with _', () => {
    // Bytes that produce + and / in standard base64
    // 0xfb, 0xef, 0xbe = standard base64 "++--" territory
    const bytes = new Uint8Array([0xfb, 0xef, 0xbe]);
    const result = encodeBase64url(bytes);
    assert.ok(!result.includes('+'), 'should not contain +');
    assert.ok(!result.includes('/'), 'should not contain /');
    assert.ok(!result.includes('='), 'should not contain padding');
  });

  it('strips padding', () => {
    // Single byte "A" => base64 "QQ==" => base64url "QQ"
    const bytes = new Uint8Array([0x41]);
    const result = encodeBase64url(bytes);
    assert.ok(!result.endsWith('='), 'should not end with =');
    assert.equal(result, 'QQ');
  });
});

describe('decodeBase64url', () => {
  it('decodes empty string', () => {
    const result = decodeBase64url('');
    assert.equal(result.length, 0);
  });

  it('decodes known values', () => {
    const result = decodeBase64url('SGVsbG8');
    const str = new TextDecoder().decode(result);
    assert.equal(str, 'Hello');
  });

  it('handles base64url characters (- and _)', () => {
    // Encode then decode with special characters
    const original = new Uint8Array([0xfb, 0xef, 0xbe]);
    const encoded = encodeBase64url(original);
    const decoded = decodeBase64url(encoded);
    assert.deepEqual(decoded, original);
  });

  it('handles strings without padding', () => {
    const result = decodeBase64url('QQ');
    assert.equal(result.length, 1);
    assert.equal(result[0], 0x41);
  });
});

describe('encodeBase64url / decodeBase64url round-trip', () => {
  it('round-trips arbitrary bytes', () => {
    const original = new Uint8Array([0, 1, 2, 128, 255, 127, 63, 191]);
    const encoded = encodeBase64url(original);
    const decoded = decodeBase64url(encoded);
    assert.deepEqual(decoded, original);
  });

  it('round-trips 32 random-ish bytes', () => {
    const original = new Uint8Array(32);
    for (let i = 0; i < 32; i++) original[i] = (i * 7 + 13) % 256;
    const encoded = encodeBase64url(original);
    const decoded = decodeBase64url(encoded);
    assert.deepEqual(decoded, original);
  });

  it('round-trips large payload', () => {
    const original = new Uint8Array(1024);
    for (let i = 0; i < 1024; i++) original[i] = i % 256;
    const encoded = encodeBase64url(original);
    const decoded = decodeBase64url(encoded);
    assert.deepEqual(decoded, original);
  });
});

describe('derivePodId', () => {
  it('derives a base64url string from an Ed25519 public key', async () => {
    const keyPair = await crypto.subtle.generateKey(
      { name: 'Ed25519' },
      true,
      ['sign', 'verify']
    );
    const podId = await derivePodId(keyPair.publicKey);
    assert.equal(typeof podId, 'string');
    // SHA-256 hash is 32 bytes => base64url is 43 chars (no padding)
    assert.equal(podId.length, 43);
    // Should only contain base64url characters
    assert.ok(/^[A-Za-z0-9_-]+$/.test(podId));
  });

  it('produces deterministic output for same key', async () => {
    const keyPair = await crypto.subtle.generateKey(
      { name: 'Ed25519' },
      true,
      ['sign', 'verify']
    );
    const id1 = await derivePodId(keyPair.publicKey);
    const id2 = await derivePodId(keyPair.publicKey);
    assert.equal(id1, id2);
  });

  it('produces different IDs for different keys', async () => {
    const kp1 = await crypto.subtle.generateKey(
      { name: 'Ed25519' },
      true,
      ['sign', 'verify']
    );
    const kp2 = await crypto.subtle.generateKey(
      { name: 'Ed25519' },
      true,
      ['sign', 'verify']
    );
    const id1 = await derivePodId(kp1.publicKey);
    const id2 = await derivePodId(kp2.publicKey);
    assert.notEqual(id1, id2);
  });
});

describe('PodIdentity', () => {
  describe('constructor', () => {
    it('stores keyPair and podId', () => {
      const identity = new PodIdentity({
        keyPair: { publicKey: 'pub', privateKey: 'priv' },
        podId: 'test-id',
      });
      assert.equal(identity.podId, 'test-id');
      assert.deepEqual(identity.keyPair, { publicKey: 'pub', privateKey: 'priv' });
    });
  });

  describe('generate', () => {
    it('creates a valid PodIdentity with Ed25519 keys', async () => {
      const identity = await PodIdentity.generate();
      assert.ok(identity instanceof PodIdentity);
      assert.equal(typeof identity.podId, 'string');
      assert.equal(identity.podId.length, 43);
      assert.ok(identity.keyPair.publicKey);
      assert.ok(identity.keyPair.privateKey);
    });

    it('generates unique identities', async () => {
      const id1 = await PodIdentity.generate();
      const id2 = await PodIdentity.generate();
      assert.notEqual(id1.podId, id2.podId);
    });
  });

  describe('sign and verify', () => {
    it('signs data and verifies the signature', async () => {
      const identity = await PodIdentity.generate();
      const data = new TextEncoder().encode('test message');
      const signature = await identity.sign(data);

      assert.ok(signature instanceof Uint8Array);
      assert.ok(signature.length > 0);

      const valid = await PodIdentity.verify(
        identity.keyPair.publicKey,
        signature,
        data
      );
      assert.equal(valid, true);
    });

    it('rejects tampered data', async () => {
      const identity = await PodIdentity.generate();
      const data = new TextEncoder().encode('original');
      const signature = await identity.sign(data);

      const tampered = new TextEncoder().encode('tampered');
      const valid = await PodIdentity.verify(
        identity.keyPair.publicKey,
        signature,
        tampered
      );
      assert.equal(valid, false);
    });

    it('rejects wrong public key', async () => {
      const id1 = await PodIdentity.generate();
      const id2 = await PodIdentity.generate();
      const data = new TextEncoder().encode('test');
      const signature = await id1.sign(data);

      const valid = await PodIdentity.verify(
        id2.keyPair.publicKey,
        signature,
        data
      );
      assert.equal(valid, false);
    });
  });

  describe('argument order (publicKey, signature, data)', () => {
    it('matches crypto.subtle.verify argument order', async () => {
      const identity = await PodIdentity.generate();
      const data = new TextEncoder().encode('webcrypto order');
      const signature = await identity.sign(data);
      const publicKey = identity.keyPair.publicKey;

      const mine = await PodIdentity.verify(publicKey, signature, data);
      const native = await crypto.subtle.verify('Ed25519', publicKey, signature, data);
      assert.equal(mine, true);
      assert.equal(mine, native);

      const other = await PodIdentity.generate();
      assert.equal(
        await PodIdentity.verify(other.keyPair.publicKey, signature, data),
        await crypto.subtle.verify('Ed25519', other.keyPair.publicKey, signature, data)
      );
    });

    it('throws TypeError on the old (publicKey, data, signature) order', async () => {
      const identity = await PodIdentity.generate();
      const data = new TextEncoder().encode('old order');
      const signature = await identity.sign(data);
      assert.equal(signature.byteLength, 64);

      await assert.rejects(
        PodIdentity.verify(identity.keyPair.publicKey, data, signature),
        (err) => err instanceof TypeError && /\(publicKey, signature, data\)/.test(err.message)
      );
    });

    it('does not throw for a wrong-length signature when data is not 64 bytes', async () => {
      const identity = await PodIdentity.generate();
      assert.equal(
        await PodIdentity.verify(
          identity.keyPair.publicKey,
          new Uint8Array(10),
          new Uint8Array(10)
        ),
        false
      );
    });

    it('verifies a message that is itself 64 bytes in the new order', async () => {
      const identity = await PodIdentity.generate();
      const data = new Uint8Array(64).fill(7);
      const signature = await identity.sign(data);
      assert.equal(
        await PodIdentity.verify(identity.keyPair.publicKey, signature, data),
        true
      );
    });
  });
});
