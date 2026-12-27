import { silentCatch } from './silent-catch.mjs'

/** How long a connection stays after its channels were closed, so that the peer hears of it. */
export const CLOSE_LINGER_MS = 3000

/** What ends the wait of each connection that stays. @type {Set<() => void>} */
const staying = new Set()

/** The process or the page ends: this is the last moment to tell the peer at all. */
const endAll = () => { for (const over of [...staying]) over() }

const inNode = typeof globalThis.process?.once === 'function'
function watchForTheEnd(on) {
  if (inNode) process[on ? 'on' : 'off']('exit', endAll)
  else globalThis[on ? 'addEventListener' : 'removeEventListener']?.('pagehide', endAll)
}

/**
 * Close an RTCPeerConnection whose data channels were just closed.
 *
 * `pc.close()` drops the connection at once. What it still sends to the peer goes out one time only, so when that packet is lost, the
 * peer notices after 20 to 40 s, when ICE gives up. The close of a data channel is sent again until it has arrived, but only while
 * the connection is there. So this one stays until the peer has let the connection go, which it does when it hears of the close, or for
 * `CLOSE_LINGER_MS`. When both sides close at the same moment, each waits for the other and both stay for the whole time: in Node the
 * `close` event of a data channel comes at once, not when the peer has answered, so it cannot end the wait.
 *
 * The caller must have detached its listeners: the peer can still send, and open channels, until it hears of the close. The timer keeps a Node process alive for that time. When the process
 * or the page ends before, the connection is closed then.
 * @param {RTCPeerConnection} pc
 * @returns {() => void} Closes it now, if it is still there.
 */
export function closePeerConnection(pc) {
  let ended = false
  const over = () => {
    if (ended) return
    ended = true
    clearTimeout(timer)
    if (staying.delete(over) && staying.size === 0) watchForTheEnd(false)
    pc.removeEventListener?.('connectionstatechange', changed)
    try { pc.close() } catch (e) { silentCatch('close-peer-connection', 'close', e) }
  }
  const changed = () => { if (pc.connectionState === 'closed' || pc.connectionState === 'failed') over() }
  let timer
  if (pc.connectionState !== 'connected' || !pc.addEventListener) { over(); return over }
  timer = setTimeout(over, CLOSE_LINGER_MS)
  if (staying.size === 0) watchForTheEnd(true)
  staying.add(over)
  pc.addEventListener('connectionstatechange', changed)
  return over
}
