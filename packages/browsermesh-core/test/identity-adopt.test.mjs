// Run with: node --import ./test/_setup-globals.mjs --test test/identity-adopt.test.mjs
// #484: MeshIdentityManager#adopt takes a key that already exists (a PodIdentity, a CryptoKeyPair that may be
// non-extractable, or a signer) and never reads the private key; export() says so clearly and save() skips it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  MeshIdentityManager,
  InMemoryIdentityStorage,
  IdentityNotExportableError,
  IdentityWallet,
  PodIdentity,
  derivePodId,
} from '../src/index.mjs';

const generate = (extractable) => crypto.subtle.generateKey({ name: 'Ed25519' }, extractable, ['sign', 'verify']);
const DATA = new TextEncoder().encode('adopted');
const rawOf = async (publicKey) => new Uint8Array(await crypto.subtle.exportKey('raw', publicKey));

/** A signer as a vault or an extension would give: the raw public key and a sign function; the private key stays behind it. */
async function makeSigner() {
  const pair = await generate(false);
  let calls = 0;
  return {
    pair,
    signer: {
      publicKey: await rawOf(pair.publicKey),
      sign: async (data) => { calls++; return new Uint8Array(await crypto.subtle.sign('Ed25519', pair.privateKey, data)); },
    },
    calls: () => calls,
  };
}

describe('MeshIdentityManager#adopt', () => {
  it('a non-extractable CryptoKeyPair: the pod id of its public key, and it signs', async () => {
    const pair = await generate(false);
    assert.equal(pair.privateKey.extractable, false);
    const mgr = new MeshIdentityManager();
    const summary = await mgr.adopt(pair, 'page-key');

    assert.equal(summary.podId, await derivePodId(pair.publicKey));
    assert.equal(summary.label, 'page-key');
    assert.match(summary.did, /^did:key:z/);
    assert.deepEqual(summary.metadata, {});
    assert.equal(mgr.getDefault().podId, summary.podId, 'the first identity is the default, as with create()');
    assert.equal(mgr.getIdentity(summary.podId).keyPair.privateKey, pair.privateKey, 'the same key object, not a copy');

    const sig = await mgr.sign(summary.podId, DATA);
    assert.equal(await mgr.verify(await mgr.getPublicKeyBytes(summary.podId), sig, DATA), true);
  });

  it('an extractable CryptoKeyPair is adopted too, and still exports', async () => {
    const pair = await generate(true);
    const mgr = new MeshIdentityManager();
    const { podId } = await mgr.adopt(pair, 'plain', { metadata: { from: 'test' } });
    assert.deepEqual(mgr.get(podId).metadata, { from: 'test' });
    const jwk = await mgr.export(podId);
    assert.equal(jwk.kty, 'OKP');
    const again = await new MeshIdentityManager().import(jwk, 'restored');
    assert.equal(again.podId, podId);
  });

  it('a signer: every signature goes through it', async () => {
    const { pair, signer, calls } = await makeSigner();
    const mgr = new MeshIdentityManager();
    const { podId } = await mgr.adopt(signer, 'vault');
    assert.equal(podId, await derivePodId(pair.publicKey));
    assert.equal(calls(), 0, 'no test signature unless asked');
    const sig = await mgr.sign(podId, DATA);
    assert.equal(calls(), 1);
    assert.equal(await mgr.verify(signer.publicKey, sig, DATA), true);
    assert.equal(mgr.getIdentity(podId).isExternalSigner, true);
  });

  it('a signer with check: true is used once, and one that does not match its public key is refused', async () => {
    const { signer, calls } = await makeSigner();
    await new MeshIdentityManager().adopt(signer, 'vault', { check: true });
    assert.equal(calls(), 1);

    const other = await makeSigner();
    const mismatched = { publicKey: signer.publicKey, sign: other.signer.sign };
    const mgr = new MeshIdentityManager();
    await assert.rejects(mgr.adopt(mismatched, 'bad', { check: true }), /does not match the public key/);
    assert.equal(mgr.size, 0);
  });

  it('a PodIdentity, and one whose pod id does not match its key is refused', async () => {
    const identity = await PodIdentity.generate({ extractable: false });
    const mgr = new MeshIdentityManager();
    const { podId } = await mgr.adopt(identity, 'made-elsewhere');
    assert.equal(podId, identity.podId);
    assert.equal(mgr.getIdentity(podId), identity);

    const forged = new PodIdentity({ keyPair: identity.keyPair, podId: 'A'.repeat(43) });
    await assert.rejects(new MeshIdentityManager().adopt(forged, 'forged'), TypeError);
  });

  it('adopting a pod id it already holds changes nothing', async () => {
    const pair = await generate(false);
    const mgr = new MeshIdentityManager();
    const first = await mgr.adopt(pair, 'one');
    const second = await mgr.adopt(pair, 'two');
    assert.equal(second.podId, first.podId);
    assert.equal(second.label, 'one');
    assert.equal(mgr.size, 1);
  });

  it('refuses what is none of the three shapes, a non-Ed25519 pair, and a missing label', async () => {
    const mgr = new MeshIdentityManager();
    for (const bad of [undefined, null, 'key', 7, {}, { publicKey: new Uint8Array(32) }, { privateKeyJwk: {} }]) {
      await assert.rejects(mgr.adopt(bad, 'x'), TypeError);
    }
    const p256 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    await assert.rejects(mgr.adopt(p256, 'x'), TypeError);
    await assert.rejects(mgr.adopt(await generate(false), ''), /Label is required/);
    assert.equal(mgr.size, 0);
  });

  it('logs identity:adopt', async () => {
    const events = [];
    const mgr = new MeshIdentityManager({ onLog: (event, data) => events.push([event, data]) });
    const { podId } = await mgr.adopt(await generate(false), 'logged');
    assert.deepEqual(events, [['identity:adopt', { podId, label: 'logged' }]]);
  });

  it('is the identity an IdentityWallet signs with', async () => {
    const mgr = new MeshIdentityManager();
    const { podId } = await mgr.adopt(await generate(false), 'wallet');
    const wallet = new IdentityWallet({ identityManager: mgr });
    const sig = await wallet.sign(podId, DATA);
    assert.equal(await mgr.verify(await mgr.getPublicKeyBytes(podId), sig, DATA), true);
  });
});

describe('export() and save() for a key that cannot be read', () => {
  it('export() of an adopted non-extractable key pair throws IdentityNotExportableError, with or without a passphrase', async () => {
    const mgr = new MeshIdentityManager();
    const { podId } = await mgr.adopt(await generate(false), 'page-key');
    for (const args of [[podId], [podId, 'a passphrase']]) {
      await assert.rejects(mgr.export(...args), (e) => {
        assert.ok(e instanceof IdentityNotExportableError);
        assert.equal(e.name, 'IdentityNotExportableError');
        assert.equal(e.code, 'IDENTITY_NOT_EXPORTABLE');
        assert.equal(e.podId, podId);
        assert.match(e.message, /cannot be exported: its private key is non-extractable or held by an external signer/);
        return true;
      });
    }
  });

  it('export() of a signer identity throws the same error', async () => {
    const { signer } = await makeSigner();
    const mgr = new MeshIdentityManager();
    const { podId } = await mgr.adopt(signer, 'vault');
    await assert.rejects(mgr.export(podId), IdentityNotExportableError);
  });

  it('export() of a derived realm identity throws the same error', async () => {
    const mgr = new MeshIdentityManager();
    mgr.createSeed();
    const { podId } = await mgr.deriveRealmIdentity('realm-a');
    await assert.rejects(mgr.export(podId), IdentityNotExportableError);
  });

  it('export() of a created or imported identity is unchanged', async () => {
    const mgr = new MeshIdentityManager();
    const { podId } = await mgr.create('plain');
    const jwk = await mgr.export(podId);
    assert.equal(typeof jwk.d, 'string');
    const envelope = await mgr.export(podId, 'a passphrase');
    assert.equal(envelope.encrypted, true);
    await assert.rejects(mgr.export('nope'), /Unknown identity/);
  });

  it('save() skips what it cannot read, keeps the rest, and says which it skipped', async () => {
    const storage = new InMemoryIdentityStorage();
    const events = [];
    const mgr = new MeshIdentityManager({ storage, onLog: (event, data) => events.push([event, data]) });
    const kept = await mgr.create('kept');
    const adopted = await mgr.adopt(await generate(false), 'page-key');
    const { signer } = await makeSigner();
    const signed = await mgr.adopt(signer, 'vault');
    const extractable = await mgr.adopt(await generate(true), 'plain-pair');
    await mgr.save();

    assert.deepEqual(
      events.filter(([event]) => event === 'identity:save:skipped').map(([, data]) => data),
      [{ podId: adopted.podId, reason: 'not-exportable' }, { podId: signed.podId, reason: 'not-exportable' }]
    );
    const loaded = new MeshIdentityManager({ storage });
    await loaded.load();
    assert.deepEqual(loaded.list().map((s) => s.podId).sort(), [kept.podId, extractable.podId].sort());
  });
});
