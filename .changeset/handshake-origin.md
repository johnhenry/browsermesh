---
"@johnhenry/browsermesh-transport": patch
---

`CrossOriginHandshake.initiate()` takes the origin as a URL too, for example `https://a.test/`. Before, the slash at the end made it time out, although the other side had answered. Something that names no one origin (`'*'`, `'null'`, `'a.test'`) now gives an error at once instead of a timeout. `registerPeer()` does both since 0.15.0.
