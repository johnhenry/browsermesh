/** For one peer: as many offers as this, and for as long after the last time one came. */
export const MAX_OFFERS = 64
export const REMEMBER_MS = 60 * 60 * 1000
/** Peers for each identity. */
export const MAX_PEERS = 256
const MAX_KEY_CHARS = 256

/** identity of this pod -> pod id of the peer -> offer -> when it came last. All connections of a pod share it. @type {WeakMap<object, Map<string, Map<string, number>>>} */
const used = new WeakMap()

/** What tells one offer from another: each RTCPeerConnection has its own session id. Not the text, which can be long. */
function keyOf(sdp) {
  const session = /^o=\S+ (\S+) /m.exec(sdp)?.[1]
  const ufrag = /^a=ice-ufrag:(\S+)/m.exec(sdp)?.[1]
  return session && ufrag ? `${session} ${ufrag}`.slice(0, MAX_KEY_CHARS) : null
}

/** Whether an offer that this peer signed has come before. */
export function isUsed(identity, podId, sdp) {
  const at = used.get(identity)?.get(podId)?.get(keyOf(sdp))
  return at !== undefined && performance.now() - at < REMEMBER_MS
}

/** Remember an offer whose signature is good. @returns {boolean} whether it had come before */
export function markUsed(identity, podId, sdp) {
  const key = keyOf(sdp)
  if (key === null) return false
  const before = isUsed(identity, podId, sdp)
  if (!used.has(identity)) used.set(identity, new Map())
  const peers = used.get(identity)
  const offers = peers.get(podId) ?? new Map()
  // The one that came last goes to the end, so the first is always the oldest.
  peers.delete(podId)
  peers.set(podId, offers)
  offers.delete(key)
  offers.set(key, performance.now())
  if (offers.size > MAX_OFFERS) offers.delete(offers.keys().next().value)
  if (peers.size > MAX_PEERS) peers.delete(peers.keys().next().value)
  return before
}

/** For tests. */
export const usedOffers = (identity) => [...used.get(identity)?.values() ?? []].map((offers) => offers.size)
