// A hosted module that posts messages of its own on the channel to the host.
import { parentPort } from 'node:worker_threads'

const post = (message) => (parentPort ? parentPort.postMessage(message) : process.send(message))
const NO_TEXT = { toString: null, valueOf: null }

export function start() {
  post({ type: 'log', line: NO_TEXT })
}

export async function handle({ payload }) {
  if (payload === 'big') return 10n
  if (payload === 'cycle') { const reply = {}; reply.reply = reply; return reply }
  if (payload === 'function') return () => {}
  if (payload?.bytes) {
    const { type, bytes } = payload
    if (type === 'nested') return { rows: [1, { data: new Uint8Array(bytes).fill(200) }] }
    return new globalThis[type](type === 'Float32Array' ? bytes / 4 : bytes)
  }
  if (payload === 'long line') {
    const write = (text) => new Promise((resolve) => process.stdout.write(text, resolve))
    for (let i = 0; i < 40; i++) await write('x'.repeat(1 << 18))
    await write('end of it\nnext\n')
    return 'written'
  }
  // The host numbers its requests from 1; this is the first.
  post({ type: 'start-error', message: NO_TEXT })
  post({ type: 'reply', id: 1, ok: false, message: NO_TEXT })
  return new Promise(() => {})
}
