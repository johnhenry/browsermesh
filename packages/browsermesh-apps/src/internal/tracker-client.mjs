/**
 * What a rendezvous through a WebTorrent tracker needs of the tracker (#506,
 * docs/design/tracker-rendezvous.md): the names and keys that come from a
 * topic, the sealed boxes that carry the descriptions, and the WebSocket
 * protocol of the tracker. Who offers and who answers is not decided here.
 *
 * A tracker relays one offer and one answer between two members that announce
 * the same info hash, and picks who gets an offer. It is not trusted: it may
 * drop, delay, repeat or swap what it relays, and it sees the address of each
 * member. The seal keeps descriptions and addresses in them from it. It does
 * not say who made a box: everybody who knows the topic can make one.
 *
 * Browser-safe: `WebSocket` and WebCrypto only.
 */

import { timerMs } from './timer-ms.mjs'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

const TOPIC_DOMAIN = 'browsermesh-topic-v1'
const SEAL_PREFIX = 'bm1.'
const NONCE_BYTES = 12
const TAG_BYTES = 16

/** Longer messages of a tracker, and longer boxes, are not read. A description with its candidates has about 2 to 4 KB. */
const MAX_MESSAGE_CHARS = 256 * 1024
export const MAX_BOX_CHARS = 64 * 1024

/** The pause between two announces, if the tracker does not say, and the limits for what it says. */
const DEFAULT_INTERVAL_MS = 120_000
const MIN_INTERVAL_MS = 15_000
const MAX_INTERVAL_MS = 60 * 60 * 1000

/** The pause before a new connection to the tracker, twice as long after each failure, until one has worked for `STEADY_MS`. */
const RETRY_MS = 2000
const MAX_RETRY_MS = 5 * 60 * 1000
const STEADY_MS = 30_000

/** The protocol has 20-byte values as strings, one character for each byte. */
const toBinaryString = (bytes) => String.fromCharCode(...bytes)

function toBase64url(bytes) {
  let bin = ''
  for (const byte of bytes) bin += String.fromCharCode(byte)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Throws for what is not base64url. */
const fromBase64url = (text) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))

/**
 * What a topic stands for. The info hash is public: the tracker sees it. Who can guess the topic can compute both.
 * @param {string} topic
 * @returns {Promise<{ infoHash: Uint8Array, key: CryptoKey }>}
 */
export async function topicKeys(topic) {
  const hashed = await crypto.subtle.digest('SHA-256', encoder.encode(`${TOPIC_DOMAIN}\0${topic}`))
  const base = await crypto.subtle.importKey('raw', encoder.encode(topic), 'HKDF', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: encoder.encode(`${TOPIC_DOMAIN} seal`) },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  )
  return { infoHash: new Uint8Array(hashed).slice(0, 20), key }
}

/** A box opens only for the same topic and the same leg: an answer cannot be passed on as an offer. */
const boxedFor = (infoHash, leg) => new Uint8Array([...infoHash, ...encoder.encode(leg)])

/**
 * @param {{ infoHash: Uint8Array, key: CryptoKey }} keys - From `topicKeys()`.
 * @param {'offer'|'answer'} leg
 * @param {object} payload
 * @returns {Promise<string>}
 */
export async function seal({ infoHash, key }, leg, payload) {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES))
  const box = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: boxedFor(infoHash, leg) }, key, encoder.encode(JSON.stringify(payload)))
  return SEAL_PREFIX + toBase64url(new Uint8Array([...nonce, ...new Uint8Array(box)]))
}

/**
 * Open a box. Never throws: anybody can send anything.
 * @returns {Promise<object|null>} Null for whatever is not a box of this topic and this leg with an object in it.
 */
export async function unseal({ infoHash, key }, leg, text) {
  try {
    if (typeof text !== 'string' || text.length > MAX_BOX_CHARS || !text.startsWith(SEAL_PREFIX)) return null
    const bytes = fromBase64url(text.slice(SEAL_PREFIX.length))
    if (bytes.length <= NONCE_BYTES + TAG_BYTES) return null
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(0, NONCE_BYTES), additionalData: boxedFor(infoHash, leg) }, key, bytes.slice(NONCE_BYTES),
    )
    const payload = JSON.parse(decoder.decode(plain))
    return payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? payload : null
  } catch { return null }
}

/**
 * Membership in one swarm at one tracker: announces at the pace that the tracker asks for, and connects again when the connection
 * is lost, with growing pauses and as another member (`peer_id`), so the tracker cannot tell that it is the same one by that.
 *
 * @param {object} opts
 * @param {string} opts.url - `ws:` or `wss:`
 * @param {Uint8Array} opts.infoHash
 * @param {(connection: object) => Promise<Array<{ id: string, sdp: string }>>} opts.offers - Called for each announce: the offers that go out with it.
 *   `id` is a string of 20 characters below 0x100, see `newOfferId()`. The tracker gives each one to another member, or to nobody.
 * @param {(connection: object) => void} [opts.onLost] - That connection to the tracker is gone: no answer can come to its offers.
 * @param {(sdp: string, answer: (sdp: string) => boolean) => void} opts.onOffer - An offer of another member. `answer()` sends the
 *   answer to it, and returns false if the connection to the tracker it came on is gone.
 * @param {(id: string, sdp: string) => void} opts.onAnswer - An answer to one of the offers.
 * @param {(event: { type: 'announced', intervalMs: number }|{ type: 'tracker-error', error: string }) => void} [opts.onEvent]
 * @param {typeof WebSocket} [opts._WebSocket]
 * @param {() => number} [opts._random]
 * @returns {{ stop: () => void }} `stop()` leaves the swarm for good.
 */
export function joinSwarm({ url, infoHash, offers, onLost = () => {}, onOffer, onAnswer, onEvent = () => {}, _WebSocket = globalThis.WebSocket, _random = Math.random }) {
  const hash = toBinaryString(infoHash)
  let stopped = false
  let failures = 0
  let timer = null
  let steady = null
  /** @type {{ ws: WebSocket, send: (fields: object) => boolean }|null} */
  let session = null

  const later = (ms, then) => {
    clearTimeout(timer)
    timer = setTimeout(then, timerMs(ms))
    timer.unref?.()
  }

  function connect() {
    const peerId = toBinaryString(crypto.getRandomValues(new Uint8Array(20)))
    let ws
    try { ws = new _WebSocket(url) } catch (err) { return failed(null, err?.message || String(err)) }
    const own = session = {
      ws,
      send(fields) {
        if (ws.readyState !== 1) return false
        try {
          ws.send(JSON.stringify({ action: 'announce', info_hash: hash, peer_id: peerId, ...fields }))
          return true
        } catch { return false }
      },
    }
    let announced = false
    let welcome = false
    const announce = async () => {
      if (session !== own) return
      later(DEFAULT_INTERVAL_MS, announce) // until the tracker says something else
      let made = []
      try { made = await offers(own) } catch (err) { onEvent({ type: 'tracker-error', error: `no offer could be made: ${err?.message || err}` }) }
      if (session !== own) return
      own.send({
        ...(announced ? {} : { event: 'started' }), numwant: made.length, uploaded: 0, downloaded: 0, left: 1,
        offers: made.map(({ id, sdp }) => ({ offer: { type: 'offer', sdp }, offer_id: id })),
      })
      announced = true
    }
    ws.onopen = announce
    ws.onmessage = ({ data }) => {
      if (session !== own || typeof data !== 'string' || data.length > MAX_MESSAGE_CHARS) return
      let message
      try { message = JSON.parse(data) } catch { return }
      if (message === null || typeof message !== 'object') return
      if (typeof message['failure reason'] === 'string') return failed(own, message['failure reason'].slice(0, 200))
      if (message.info_hash !== hash) return
      if (message.interval !== undefined) {
        if (!welcome) {
          welcome = true
          steady = setTimeout(() => { failures = 0 }, timerMs(STEADY_MS)) // not at once: it may close every connection right after this
          steady.unref?.()
        }
        const seconds = Math.max(...[message.interval, message['min interval']].filter((s) => typeof s === 'number' && s > 0), 0)
        const intervalMs = seconds > 0 ? Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, seconds * 1000)) : DEFAULT_INTERVAL_MS
        later(intervalMs, announce)
        onEvent({ type: 'announced', intervalMs })
      }
      if (typeof message.offer_id !== 'string' || message.offer_id.length !== 20) return
      if (typeof message.offer?.sdp === 'string' && typeof message.peer_id === 'string') {
        onOffer(message.offer.sdp, (sdp) => session === own && own.send({ to_peer_id: message.peer_id, offer_id: message.offer_id, answer: { type: 'answer', sdp } }))
      } else if (typeof message.answer?.sdp === 'string') onAnswer(message.offer_id, message.answer.sdp)
    }
    ws.onerror = () => failed(own, 'the connection to the tracker failed')
    ws.onclose = () => failed(own, 'the tracker closed the connection')
  }

  /** Give this connection up, and make another one after a pause. */
  function failed(own, error) {
    if (stopped || session !== own) return
    session = null
    clearTimeout(steady)
    if (own) { close(own.ws); onLost(own) }
    onEvent({ type: 'tracker-error', error })
    const pause = Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** Math.min(failures, 20))
    failures += 1
    later(pause / 2 + _random() * pause / 2, connect)
  }

  function close(ws) {
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
    if (ws.readyState === 0) ws.onopen = () => ws.close() // closing it now would be an error in the console of a browser
    else try { ws.close() } catch { /* it is gone */ }
  }

  connect()
  return {
    stop() {
      if (stopped) return
      stopped = true
      clearTimeout(timer)
      clearTimeout(steady)
      const own = session
      session = null
      if (!own) return
      own.send({ event: 'stopped', numwant: 0, uploaded: 0, downloaded: 0, left: 1 })
      close(own.ws)
    },
  }
}

/** @returns {string} */
export const newOfferId = () => toBinaryString(crypto.getRandomValues(new Uint8Array(20)))
