/**
 * A netway `StreamSocket` and a `net.Socket` in the shape that `runStreamConformance` of `@johnhenry/wsh/testing` drives
 * (`WshGatewayDuplex`). The rules are in wsh's `spec/stream.md`. Shared with the tests of `browsermesh-apps` and `browsermesh-egress`.
 * Not a test file.
 */
import net from 'node:net';
import { Readable } from 'node:stream';

/**
 * A StreamSocket does not tell when the connection is over, so this does, from what an application sees: both directions have
 * ended, this end discarded it, a read or a write failed, or it was closed with a reason.
 *
 * @param {import('../src/stream-socket.mjs').StreamSocket} socket
 */
export function streamSocketDuplex(socket) {
  const { promise: closed, resolve } = Promise.withResolvers();
  let read = false;
  let written = false;
  const over = () => { if (read && written) resolve(undefined); };
  const failed = (err) => { resolve(undefined); throw err; };
  const watch = setInterval(() => { if (socket.closeReason !== null) resolve(undefined); }, 10);
  closed.then(() => clearInterval(watch));
  const end = () => socket.end().then(() => { written = true; over(); });
  const discard = () => { socket.destroy(); resolve(undefined); };
  return {
    readable: new ReadableStream({
      async pull(controller) {
        const chunk = await socket.read().catch(failed);
        if (chunk !== null) return controller.enqueue(chunk);
        controller.close();
        read = true;
        over();
      },
      async cancel() { await socket.close(); resolve(undefined); },
    }, { highWaterMark: 0 }),
    writable: new WritableStream({ write: (chunk) => socket.write(chunk).catch(failed), close: end, abort: discard }),
    close() { end().catch(() => {}); },
    destroy: discard,
    closed,
    stop() { clearInterval(watch); },
  };
}

/** @param {net.Socket} socket - Made with `allowHalfOpen`. */
export function netSocketDuplex(socket) {
  const { promise: closed, resolve } = Promise.withResolvers();
  socket.on('error', () => {}); // 'close' follows
  socket.on('close', () => resolve(undefined));
  const done = (run) => new Promise((ok, no) => { run((err) => (err ? no(err) : ok())); });
  return {
    readable: Readable.toWeb(socket),
    writable: new WritableStream({
      write: (chunk) => done((cb) => socket.write(chunk, cb)),
      close: () => done((cb) => socket.end(cb)), // does not wait for the peer to finish, as Duplex.toWeb() does
      abort: () => { socket.destroy(); },
    }),
    close() { socket.end(); },
    destroy() { socket.destroy(); },
    closed,
  };
}

/** An origin for one connection: `far` is its end of it. */
export async function originDuplex() {
  const far = Promise.withResolvers();
  const sockets = [];
  const server = net.createServer({ allowHalfOpen: true }, (socket) => { sockets.push(socket); far.resolve(netSocketDuplex(socket)); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    far: far.promise,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
