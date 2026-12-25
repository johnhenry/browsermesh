---
"@johnhenry/browsermesh-apps": minor
---

Grants of `CloudStorage`, `MeshKv` and `createGrantLogService()`:

- `CloudStorage.revoke()` and `MeshKv.revoke()` take effect here at once, tell every peer that the bucket or store knows, and resolve with `{ confirmed, unconfirmed: [{ peer, reason, hasAccess }] }`. A peer that has not confirmed is told again, and when it connects. They reject only if nothing was revoked, no longer because a peer could not be reached.
- An admin passes on the revocations of another admin, and stops sending to a peer that lost `read` that way. A peer that loses only another scope is still sent what it may read.
- The grant log is sent in pages, so its size is no longer limited by what one message can have. Peers with 0.31.0 can read them, but do not confirm.
- A log that a connected peer sends adds access only if that peer is an admin of the resource. Any peer can pass on a revocation.
- `syncWith()` of `createGrantLogService()` sends one log at a time to each peer and resolves when the peer has confirmed it. A revocation does not wait for it. It rejects with `code: 'GRANT_LOG_NOT_CONFIRMED'` if a peer that answers does not. A peer that does not answer (0.31.0 and earlier) makes the first call wait up to 2 seconds. `CloudStorage.grant()` and `MeshKv.grant()` use it, so they reject in the same way; the grant is made here then, and `grant()` can be called again.
- A store that is opened again asks the founder and the admins it had the log from for it.
- An admin identity that is not the pod id of its node (`signedByPodId`) works if that node has this release too: it sends a statement signed by the identity. `unconfirmed` lists such an identity with `signsOn`, the node that signs with it.
- New on the API of `createGrantLogService()`: `revocationsConfirmed()`, and the event `grant-log:revocations-confirmed`. New on `GrantLog`: `mergeFrom()`, `speaksFor()`, `speakersOf()`. `mergeRemote()` stays, for a complete log that you trust.
