---
"@johnhenry/browsermesh-apps": minor
---

**Breaking: update all admins of a bucket or store together.** A revocation now counts over every grant that did not know of it, whatever the clocks say. Before, a grant by an admin whose clock was ahead could give a revoked peer its access back. A grant that was made without knowing of a revocation does not count any more: the admins get `cloud-storage:grant-held-back` or `mesh-kv:grant-held-back`, and `grant()` again gives the access. Peers with an earlier release go on as before and are not protected. Grants by an admin with an earlier release do not count over a revocation made with this one. After all admins are updated, call `revoke()` again for every peer that must stay out (#657). An admin whose page was loaded again gets back from the other peers what it had revoked, when its new grant is held back.
