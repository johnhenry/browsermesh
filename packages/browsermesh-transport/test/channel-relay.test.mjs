// Run with: node --import ./test/_setup-globals.mjs --test test/channel-relay.test.mjs
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { BroadcastChannel as RealBroadcastChannel } from 'node:worker_threads';

import {
  ChannelRelay,
} from '../src/channel-relay.mjs';

describe('ChannelRelay', () => {
  let relay;

  beforeEach(() => {
    relay = new ChannelRelay({ port: 0 });
  });

  afterEach(() => {
    relay.stop();
  });

  // ── constructor ──────────────────────────────────────────

  it('stores config from constructor', () => {
    const r = new ChannelRelay({ port: 9090, path: '/hook' });
    assert.equal(r.config.port, 9090);
    assert.equal(r.config.path, '/hook');
  });

  it('defaults path to /webhook', () => {
    assert.equal(relay.config.path, '/webhook');
  });

  // ── createInboundMessage ─────────────────────────────────

  it('normalizes raw webhook payload', () => {
    const msg = relay.createInboundMessage({
      body: 'hello from webhook',
      sender: 'external-system',
      id: 'wh_1',
    });
    assert.equal(msg.id, 'wh_1');
    assert.equal(msg.content, 'hello from webhook');
    assert.equal(msg.sender.name, 'external-system');
    assert.equal(msg.channel, 'relay');
    assert.equal(typeof msg.timestamp, 'number');
  });

  it('generates id when missing', () => {
    const msg = relay.createInboundMessage({ body: 'test' });
    assert.ok(msg.id);
    assert.ok(msg.id.length > 0);
  });

  it('defaults sender to unknown', () => {
    const msg = relay.createInboundMessage({ body: 'anon' });
    assert.equal(msg.sender.name, 'Unknown');
  });

  // ── lifecycle ────────────────────────────────────────────

  it('start sets running to true', () => {
    relay.start();
    assert.equal(relay.running, true);
  });

  it('stop sets running to false', () => {
    relay.start();
    relay.stop();
    assert.equal(relay.running, false);
  });

  it('double stop is safe', () => {
    relay.start();
    relay.stop();
    relay.stop();
    assert.equal(relay.running, false);
  });

  // ── onMessage ────────────────────────────────────────────

  it('registers and invokes message callback', () => {
    const received = [];
    relay.onMessage((msg) => received.push(msg));
    relay.start();
    relay.handleWebhook({ body: 'test payload', sender: 'sys' });
    assert.equal(received.length, 1);
    assert.equal(received[0].content, 'test payload');
  });

  it('does not invoke callback when stopped', () => {
    const received = [];
    relay.onMessage((msg) => received.push(msg));
    // not started
    relay.handleWebhook({ body: 'ignored' });
    assert.equal(received.length, 0);
  });

  // ── sendMessage ──────────────────────────────────────────

  it('sendMessage posts to BroadcastChannel', () => {
    const posted = [];
    relay._bc = { postMessage: (m) => posted.push(m) };
    relay.start();
    relay.sendMessage('hello relay');
    assert.equal(posted.length, 1);
    assert.equal(posted[0].text, 'hello relay');
    assert.equal(posted[0].channel, 'relay');
    assert.equal(posted[0].sender, 'browsermesh', 'the display name of the default sender');
  });

  it('the default BroadcastChannel name is browsermesh-relay; a given one is kept', () => {
    assert.equal(relay.config.bcName, 'browsermesh-relay');
    assert.equal(new ChannelRelay({ bcName: 'mine' }).config.bcName, 'mine');
  });

  it('sendMessage returns false when not running', () => {
    const ok = relay.sendMessage('nope');
    assert.equal(ok, false);
  });

  // ── BroadcastChannel relay ───────────────────────────────

  it('relays inbound from BroadcastChannel', () => {
    const received = [];
    relay.onMessage((msg) => received.push(msg));
    relay.start();
    // Simulate BC message
    relay._handleBcMessage({ data: { text: 'from bc', sender: 'peer' } });
    assert.equal(received.length, 1);
    assert.equal(received[0].content, 'from bc');
    assert.equal(received[0].sender.name, 'peer');
  });

  // ── route table ──────────────────────────────────────────

  it('addRoute registers a named route', () => {
    relay.addRoute('notify', (payload) => payload);
    assert.ok(relay.hasRoute('notify'));
  });

  it('removeRoute removes a named route', () => {
    relay.addRoute('temp', () => {});
    relay.removeRoute('temp');
    assert.equal(relay.hasRoute('temp'), false);
  });

  it('handleWebhook dispatches to named route', () => {
    const calls = [];
    relay.addRoute('alert', (payload) => calls.push(payload));
    relay.start();
    relay.handleWebhook({ body: 'fire', route: 'alert' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body, 'fire');
  });
});

// ── Two default names during the rename (#494) ─────────────
//
// Over Node's real BroadcastChannel. Releases before 0.14 used one channel,
// `clawser-relay`; a later release will use one channel, `browsermesh-relay`.
// A relay given one of those names explicitly is exactly such a peer.

describe('ChannelRelay between releases with different default names', () => {
  const stub = globalThis.BroadcastChannel;
  let open;

  beforeEach(() => {
    globalThis.BroadcastChannel = RealBroadcastChannel;
    open = [];
  });
  afterEach(() => {
    for (const r of open) r.stop();
    globalThis.BroadcastChannel = stub;
  });

  function peer(opts) {
    const r = new ChannelRelay(opts);
    r.received = [];
    r.onMessage((m) => r.received.push(m.content));
    r.start();
    open.push(r);
    return r;
  }
  const earlier = () => peer({ bcName: 'clawser-relay' });
  const later = () => peer({ bcName: 'browsermesh-relay' });

  /** Every message sent so far has been delivered once a later one, on each channel, has. */
  async function settled() {
    for (const name of ['clawser-relay', 'browsermesh-relay']) {
      const rx = new RealBroadcastChannel(name);
      const tx = new RealBroadcastChannel(name);
      const got = new Promise((resolve) => {
        rx.onmessage = (e) => { if (e.data?.text === 'fence') resolve(); };
      });
      tx.postMessage({ text: 'fence' });
      await got;
      rx.close();
      tx.close();
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  const heard = (r) => r.received.filter((t) => t !== 'fence');

  it('this release and an earlier one hear each other, once', async () => {
    const now = peer();
    const old = earlier();
    assert.equal(now.sendMessage('from now'), true);
    assert.equal(old.sendMessage('from old'), true);
    await settled();
    assert.deepEqual(heard(now), ['from old']);
    assert.deepEqual(heard(old), ['from now']);
  });

  it('this release and a later one that dropped the old name hear each other, once', async () => {
    const now = peer();
    const next = later();
    now.sendMessage('from now');
    next.sendMessage('from next');
    await settled();
    assert.deepEqual(heard(now), ['from next']);
    assert.deepEqual(heard(next), ['from now']);
  });

  it('two peers on this release get each message once, in order, and never their own', async () => {
    const a = peer();
    const b = peer();
    for (let i = 0; i < 50; i++) a.sendMessage(`m${i}`);
    // The same text twice is two messages.
    a.sendMessage('same');
    a.sendMessage('same');
    await settled();
    assert.deepEqual(heard(b), [...Array.from({ length: 50 }, (_, i) => `m${i}`), 'same', 'same']);
    assert.deepEqual(heard(a), []);
  });

  it('a given bcName is the only channel used', async () => {
    const mine = peer({ bcName: 'mine' });
    const now = peer();
    const old = earlier();
    mine.sendMessage('private');
    now.sendMessage('public');
    await settled();
    assert.deepEqual(heard(mine), []);
    assert.deepEqual(heard(now), []);
    assert.deepEqual(heard(old), ['public']);
  });

  it('with only the earlier channel available, messages still arrive', async () => {
    // The channel on the new name cannot be opened by one of two peers.
    class NoNewName extends RealBroadcastChannel {
      constructor(name) {
        if (name === 'browsermesh-relay') throw new Error('refused');
        super(name);
      }
    }
    globalThis.BroadcastChannel = NoNewName;
    const limited = peer();
    globalThis.BroadcastChannel = RealBroadcastChannel;
    const now = peer();
    assert.equal(limited.sendMessage('from limited'), true);
    now.sendMessage('from now');
    await settled();
    assert.deepEqual(heard(now), ['from limited']);
    assert.deepEqual(heard(limited), ['from now']);
  });

  it('stop() closes both channels, and start() opens them again', async () => {
    const now = peer();
    const old = earlier();
    now.stop();
    old.sendMessage('while stopped');
    await settled();
    now.start();
    old.sendMessage('after restart');
    await settled();
    assert.deepEqual(heard(now), ['after restart']);
  });
});
