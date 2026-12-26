---
"@johnhenry/browsermesh-transport": patch
"@johnhenry/browsermesh-apps": patch
---

`WebRTCPeerConnection` with an `identity`: what a peer has proven counts for the one connection it was proven on.

- A renegotiation offer, and the answer to one, must name the same DTLS fingerprints as the peer's description the connection was set up with. One with others is refused (`handleOffer()` and `handleAnswer()` throw, `descriptionFailure` is `other-certificate`), and the connection goes on as it was. ICE restarts and new tracks keep the certificate, so nothing changes for them. A peer that starts over sends a fresh offer, as before, and proves its key again.
- Once a signed description of the peer has verified, an unsigned one is refused on that connection, also without `requireSignedDescription`. Your signalling must forward the whole description object, as the README says.
- When an offer replaces a connection, a check of the connection before it that is still running no longer has an effect on the new one. A `handleOffer()`, `createOffer()` or `reconnect()` whose connection was replaced meanwhile rejects, with `superseded: true` on the error; in browsers it could wait for ever.
- With `requirePeerBinding: false`, a peer that has proven its key once has to do so again on every connection that replaces that one. So on the same `WebRTCPeerConnection` object it cannot go back to a transport before 0.6.0.
- A session description with a fingerprint line that cannot be read counts as one without a fingerprint.

Without an `identity`, only the third point changes something.
