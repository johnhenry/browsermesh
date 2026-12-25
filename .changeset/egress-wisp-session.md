---
"@johnhenry/browsermesh-egress": minor
---

With `wispCore` (which `nodeDialer()` returns), a Wisp session is served by the shared Wisp core. The grants of CONTINUE, the bounds on what is queued, the close codes and the end reasons are the same, with these differences for a client that breaks the protocol:

- A CONNECT whose host is not UTF-8 closes that stream (`0x41`) instead of the session.
- A CLOSE or a DATA frame on stream 0 ends the session `bad-frame`. The first was a goodbye and the second was ignored.
- Bytes after a CLOSE's reason or a CONTINUE's count are ignored.
