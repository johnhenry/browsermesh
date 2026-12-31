/**
 * The byte-stream rules of wsh's `spec/stream.md` (wsh issue 359), with the kit of `@johnhenry/wsh/testing`: on the sockets of a
 * `StreamSocket` pair, and on those of a `GatewayBackend` against a real wsh host and a TCP origin.
 *
 * Not stated, and so not run: S5 (a StreamSocket has no `release()`), and for the gateway S7 (what the kernel holds for the origin's
 * socket comes on top of the window).
 */
import { describe, it } from 'node:test';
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
