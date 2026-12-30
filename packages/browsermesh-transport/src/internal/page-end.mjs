import { silentCatch } from '../silent-catch.mjs'

/**
 * The connections that end with the page (#576). A tab that is closed in Chromium does not say so to its peers, which then take it for
 * connected for about 30 s; `close()` in `pagehide` tells them within milliseconds.
 *
 * Only the `RTCPeerConnection` is closed, and the transport is not told: a `close` handler of the application may connect again, and
 * the page that is going away must not send another offer. A close belongs to its connection, so it cannot end one that the next page
 * has made.
 * @type {Set<WeakRef<RTCPeerConnection>>}
 */
const open = new Set()

const gone = (pc) => pc === undefined || pc.connectionState === 'closed'

function onPageHide(event) {
  if (event?.persisted) return // the page may come back, with its connections
  for (const ref of open) {
    const pc = ref.deref()
    if (gone(pc)) continue
    try { pc.close() } catch (e) { silentCatch('page-end', 'close', e) }
  }
  open.clear()
}

let watched = null

/**
 * Close `pc` when the page goes away for good. Does nothing where there are no pages (Node).
 * @param {RTCPeerConnection} pc
 */
export function endsWithPage(pc) {
  if (typeof globalThis.addEventListener !== 'function') return
  for (const ref of open) if (gone(ref.deref())) open.delete(ref)
  open.add(new WeakRef(pc))
  if (watched === globalThis.addEventListener) return
  watched = globalThis.addEventListener
  globalThis.addEventListener('pagehide', onPageHide)
}
