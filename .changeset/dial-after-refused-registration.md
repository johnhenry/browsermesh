---
"@johnhenry/browsermesh-core": patch
---

A dial fails at once when the signalling server refuses the registration, for example with `podId already registered`: `connectToPeer()` rejects with `code: 'REGISTRATION_REFUSED'`, and `cause` is what the server said. Before, it waited for its whole timeout. `SignalingClient` has `refusal` and `onRegistrationRefused()` for the same. A connection that is already being made goes on.
