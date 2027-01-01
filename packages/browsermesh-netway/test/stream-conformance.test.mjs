/**
 * The byte-stream rules of wsh's `spec/stream.md` (wsh issue 359), with the kit of `@johnhenry/wsh/testing`: on the sockets of a
 * `StreamSocket` pair, and on those of a `GatewayBackend` against a real wsh host and a TCP origin.
 *
 * Not stated, and so not run: S5 (a StreamSocket has no `release()`), and for the gateway S7 (what the kernel holds for the origin's
 * socket comes on top of the window).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { runStreamConformance } from '@johnhenry/wsh/testing';
import { StreamSocket, DEFAULT_WINDOW_BYTES } from '../src/stream-socket.mjs';
import { startServerHost } from './real-wsh-host.mjs';
import { originDuplex, streamSocketDuplex } from './stream-duplex.mjs';

runStreamConformance(async () => {
  const [a, b] = StreamSocket.createPair().map(streamSocketDuplex);
  return { a, b, close() { a.stop(); b.stop(); } };
}, { describe, it, name: 'a pair of StreamSockets', window: DEFAULT_WINDOW_BYTES });

runStreamConformance(async ({ halfCloseIdleMs }) => {
  const bound = halfCloseIdleMs === undefined ? {} : { halfCloseIdleMs };
  const origin = await originDuplex();
  // Only the backend has the short bound. (When the host ends the connection, a StreamSocket shows it at the next read.)
  const host = await startServerHost({ allow: ['127.0.0.1'], allowPrivate: ['127.0.0.1'] }, bound);
  // The host is in this process: without a turn for each send, a writer that nothing stops would keep its sockets from being served.
  const { client } = host;
  const send = client.sendControl.bind(client);
  client.sendControl = async (message) => { await new Promise(setImmediate); return send(message); };
  const a = streamSocketDuplex(await host.backend.connect('127.0.0.1', origin.port));
  return { a, b: await origin.far, async close() { a.stop(); await host.close(); await origin.close(); } };
}, { describe, it, name: 'GatewayBackend', halfCloseIdleMs: 500 });

// The kit does not look at what an origin that reads late still gets.
describe('GatewayBackend: end(), then close(), while the origin is not reading', () => {
  it('the origin gets every byte, and is free when it has read them', async (t) => {
    const server = net.createServer({ allowHalfOpen: true });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const accepted = new Promise((resolve) => server.once('connection', (socket) => { socket.pause(); socket.on('error', () => {}); resolve(socket); }));
    const host = await startServerHost({ allow: ['127.0.0.1'], allowPrivate: ['127.0.0.1'] });
    t.after(async () => { await host.close(); server.close(); });
    const socket = await host.backend.connect('127.0.0.1', server.address().port);
    const origin = await accepted;
    t.after(() => origin.destroy());
    // Until the kernel takes no more, and the host holds nearly a window that it has given no credit for.
    let credited = 0;
    const { onGatewayMessage } = host.client;
    host.client.onGatewayMessage = (message) => { if (message.type === 0x7f) credited += message.bytes; return onGatewayMessage(message); };
    const sent = createHash('sha256');
    let length = 0;
    for (;;) {
      while (length - credited < 240_000) {
        const chunk = randomBytes(8192);
        sent.update(chunk);
        length += chunk.length;
        await socket.write(chunk);
      }
      await new Promise((r) => setTimeout(r, 400));
      if (length - credited >= 240_000) break;
    }
    await socket.end();
    await new Promise((r) => setTimeout(r, 200));
    await socket.close();
    await new Promise((r) => setTimeout(r, 200));
    const got = createHash('sha256');
    let read = 0;
    const over = new Promise((resolve) => { origin.on('end', () => resolve('end')); origin.on('close', () => resolve('close')); });
    origin.on('data', (chunk) => { got.update(chunk); read += chunk.length; });
    origin.resume();
    assert.equal(await over, 'end');
    assert.deepEqual([read, got.digest('hex')], [length, sent.digest('hex')]);
  });
});
