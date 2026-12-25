// A hosted module that posts messages of its own on the channel to the host.
import { parentPort } from 'node:worker_threads'

const post = (message) => (parentPort ? parentPort.postMessage(message) : process.send(message))
const NO_TEXT = { toString: null }

export function handle(_message) {
  // The host numbers its requests from 1; this is the first.
  post({ type: 'start-error', message: NO_TEXT })
  post({ type: 'reply', id: 1, ok: false, message: NO_TEXT })
  return new Promise(() => {})
}
