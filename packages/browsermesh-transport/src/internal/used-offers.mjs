/** Offers for each identity, of all peers and connection ids together. The one that came longest ago goes first. */
export const MAX_OFFERS = 16_384
const MAX_KEY_CHARS = 256

/** identity of this pod -> the offers that have come, the last one at the end. All connections of a pod share it. @type {WeakMap<object, Set<string>>} */
const used = new WeakMap()

/**
 * What tells one offer from another: each RTCPeerConnection has its own session id. Not the text, which can be long.
 * The connection id belongs to it: it is not signed, so an offer may have come under another one that the peer did not choose.
 */
function keyOf(podId, connectionId, sdp) {
  const session = /^o=\S+ (\S+) /m.exec(sdp)?.[1]
  const ufrag = /^a=ice-ufrag:(\S+)/m.exec(sdp)?.[1]
  if (!session || !ufrag || connectionId.length > MAX_KEY_CHARS) return null
  return JSON.stringify([podId, connectionId, `${session} ${ufrag}`.slice(0, MAX_KEY_CHARS)])
}

/** Whether an offer that this peer signed has come before, for this connection id. */
export function isUsed(identity, podId, connectionId, sdp) {
  return used.get(identity)?.has(keyOf(podId, connectionId, sdp)) === true
}

/** Remember an offer whose signature is good. @returns {boolean} whether it had come before */
export function markUsed(identity, podId, connectionId, sdp) {
  const key = keyOf(podId, connectionId, sdp)
  if (key === null) return false
  if (!used.has(identity)) used.set(identity, new Set())
  const offers = used.get(identity)
  const before = offers.delete(key)
  offers.add(key)
  if (offers.size > MAX_OFFERS) offers.delete(offers.values().next().value)
  return before
}

/** For tests. */
export const usedOffers = (identity) => used.get(identity)?.size ?? 0
