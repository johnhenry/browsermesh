---
"@johnhenry/browsermesh-apps": patch
---

An admin of a `CloudStorage` bucket or `MeshKv` store on a very slow device gets the grant log in the end. When it needed more than 30 s to check the signatures of one page, the sender gave up, and the next try began from the start, so that it could stop trying without ever having the log. It now remembers what it has checked, up to a limit of 4 MB, and goes on from there; the same after a connection that broke. The other side needs no update. (#692)
