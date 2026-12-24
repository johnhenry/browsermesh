/**
 * Spike helpers for docs/design/tracker-rendezvous.md (#506): just enough of the WebTorrent tracker's WebSocket protocol to
 * test the design's assumptions against a real `bittorrent-tracker` server. TEST CODE ONLY: nothing in `src/` imports this, and
 * the names and formats here are the design note's proposals, not an API.
 *
 * `bittorrent-tracker` is not a dependency of this package: it is in the tree through the devDependency `webtorrent`
 * (webtorrent -> torrent-discovery -> bittorrent-tracker). `loadTrackerServer()` returns null when it does not resolve.
 */

const enc = new TextEncoder()
const dec = new TextDecoder()

export const TOPIC_DOMAIN = 'browsermesh-topic-v1'
export const SEAL_PREFIX = 'bm1.'

/** The tracker protocol carries 20-byte values as 20-character strings, one character per byte. */
export const toBinaryString = (bytes) => String.fromCharCode(...bytes)
export const fromBinaryString = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0))
const b64u = (bytes) => Buffer.from(bytes).toString('base64url')
const unb64u = (s) => new Uint8Array(Buffer.from(s, 'base64url'))

/** `info_hash = first 20 bytes of SHA-256("browsermesh-topic-v1" || 0x00 || topic)` (the issue's derivation). */
export async function topicInfoHash(topic) {
  const input = new Uint8Array([...enc.encode(TOPIC_DOMAIN), 0, ...enc.encode(topic)])
  return new Uint8Array(await crypto.subtle.digest('SHA-256', input)).slice(0, 20)
}

/** The seal key: HKDF-SHA-256 over the topic, a different `info` than anything the info hash is made from. AES-256-GCM. */
export async function topicSealKey(topic) {
  const base = await crypto.subtle.importKey('raw', enc.encode(topic), 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(`${TOPIC_DOMAIN} seal`) },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

/**
 * Seal a description for the `sdp` field: `"bm1." + base64url(nonce(12) || AES-GCM(key, nonce, JSON(payload), aad))`.
 * `aad` binds the box to its place: the info hash and which leg it is (`offer` or `answer`).
 */
export async function sealDescription(key, infoHash, leg, payload) {
  const nonce = crypto.getRandomValues(new Uint8Array(12))
  const aad = new Uint8Array([...infoHash, ...enc.encode(leg)])
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, key, enc.encode(JSON.stringify(payload))))
  return SEAL_PREFIX + b64u(new Uint8Array([...nonce, ...ct]))
}

/** Open what `sealDescription` made. Resolves with the payload, or null for anything that does not open (never throws). */
export async function openDescription(key, infoHash, leg, text) {
  try {
    if (typeof text !== 'string' || !text.startsWith(SEAL_PREFIX)) return null
    const bytes = unb64u(text.slice(SEAL_PREFIX.length))
    if (bytes.length < 12 + 16) return null
    const aad = new Uint8Array([...infoHash, ...enc.encode(leg)])
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: aad }, key, bytes.slice(12))
    return JSON.parse(dec.decode(plain))
  } catch { return null }
}

/** The tracker server class, or null when `bittorrent-tracker` is not installed. */
export async function loadTrackerServer() {
  try { return (await import('bittorrent-tracker/server')).default } catch { return null }
}

/** A local WebSocket-only tracker on a loopback port. `warnings` collects what the server complained about. */
export async function startLocalTracker(Server, options = {}) {
  const server = new Server({ udp: false, http: false, ws: true, stats: false, ...options })
  const warnings = []
  server.on('warning', (err) => warnings.push(err.message))
  server.on('error', (err) => warnings.push(`error: ${err.message}`))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.ws.address()
  return {
    server,
    warnings,
    url: `ws://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/**
 * One member's socket to the tracker. `received` holds every message the tracker sent, parsed, in order; `offers` and
 * `answers` are the two kinds a member acts on.
 */
export async function trackerSocket(url, infoHash, peerId = crypto.getRandomValues(new Uint8Array(20))) {
  const ws = new WebSocket(url)
  const received = []
  const waiters = new Set()
  ws.addEventListener('message', (event) => {
    received.push(JSON.parse(typeof event.data === 'string' ? event.data : dec.decode(event.data)))
    for (const wake of [...waiters]) wake()
  })
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', () => reject(new Error(`could not reach the tracker at ${url}`)), { once: true })
  })
  const base = () => ({ action: 'announce', info_hash: toBinaryString(infoHash), peer_id: toBinaryString(peerId) })
  const api = {
    peerId,
    received,
    get offers() { return received.filter((m) => m.offer !== undefined) },
    get answers() { return received.filter((m) => m.answer !== undefined) },
    get failures() { return received.filter((m) => m['failure reason'] !== undefined) },
    /** Announce, with `offers` as `[{ offerId: Uint8Array(20), sdp: string }]` (one is handed to each other member, up to that many). */
    announce({ event = 'started', offers = [], left = 1 } = {}) {
      ws.send(JSON.stringify({
        ...base(), event, numwant: offers.length, uploaded: 0, downloaded: 0, left,
        offers: offers.map((o) => ({ offer: { type: 'offer', sdp: o.sdp }, offer_id: toBinaryString(o.offerId) })),
      }))
    },
    /** Answer an offer message this socket received. */
    answer(offerMessage, sdp) {
      ws.send(JSON.stringify({ ...base(), to_peer_id: offerMessage.peer_id, offer_id: offerMessage.offer_id, answer: { type: 'answer', sdp } }))
    },
    /** Leave the swarm: the tracker hands this member no more offers. */
    stop() { ws.send(JSON.stringify({ ...base(), event: 'stopped', numwant: 0, uploaded: 0, downloaded: 0, left: 1 })) },
    /** Send a raw message, for what a well-behaved client would not send. */
    raw(message) { ws.send(JSON.stringify(message)) },
    /** Resolve when `predicate()` is true, checked on every message; reject after `timeoutMs`. */
    until(predicate, what = 'condition', timeoutMs = 5000) {
      return new Promise((resolve, reject) => {
        const check = () => {
          if (!predicate()) return
          clearTimeout(timer); waiters.delete(check); resolve()
        }
        const timer = setTimeout(() => { waiters.delete(check); reject(new Error(`Timed out after ${timeoutMs}ms waiting for: ${what}`)) }, timeoutMs)
        waiters.add(check)
        check()
      })
    },
    close() { try { ws.close() } catch { /* gone */ } },
  }
  return api
}
