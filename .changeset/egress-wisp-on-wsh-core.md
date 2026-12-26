---
"@johnhenry/browsermesh-egress": minor
---

Wisp runs on the shared Wisp core, `@johnhenry/wsh/wisp`, instead of this package's own guard, session and codec.

**What you may have to change**

- The optional peer `@johnhenry/wsh` is now `>=0.70.0 <1.0.0` (it was `>=0.55.0`).
- A provider with Wisp on needs the core: `createMeshEgress({ wispCore })`. `nodeDialer()` returns it, so a provider that spreads `nodeDialer()` into its options changes nothing, and neither does the command line. A provider with its own `dial` imports `wispCore` from `@johnhenry/browsermesh-egress/node`; without it `start()` throws.
- A custom `dial` has to say which `address` it reached. A Wisp stream whose dial does not is refused.

The entries a page loads still contain no wsh. Grants, caps, budgets, refusal codes, close codes and audit records are the same, except:

- `wisp.classifyAddress` can only narrow: the core judges the dialled address with wsh's classifier in any case.
- When `rulesFor` answers differently for a later session of the same peer, the new caps apply to all of the peer's sessions. Each session keeps the ports and UDP it was opened with.
- The idle cut can come up to a second after `idleTimeout`.
- A destination socket that arrives after `connectTimeoutMs` is closed. It was left open before.
- `perHost` counts one address as one, however it is written.
- When a CONNECT is wrong in more than one way, the order of the checks decides its close code, and the order changed: port 0 is now `0x48` (it was `0x41`), and a host that is no destination on a port that is not allowed can be `0x41` where it was `0x48`, or the other way round.
- A UDP CONNECT to a provider with UDP off is now in the audit and the refusal counters. The client is told `0x48`, as before.
- An empty UDP datagram from a destination is not passed on to the client.
- `limits.wispBufferFrames: 1` acts as 2.
- A CONNECT whose host is not UTF-8 closes that stream (`0x41`) instead of the session.
- A CLOSE or a DATA frame on stream 0 ends the session `bad-frame`. The first was a goodbye and the second was ignored.
- Bytes after a CLOSE's reason or a CONTINUE's count are ignored.
