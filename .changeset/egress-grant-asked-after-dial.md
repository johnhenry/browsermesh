---
"@johnhenry/browsermesh-egress": patch
---

A grant that goes while its request is still being checked or dialled no longer opens a connection. The provider now asks for the grant again right before and right after every dial (`connect`, `fetch` with each redirect, `udp`, and Wisp TCP and UDP streams). If it is gone, the provider closes the socket and refuses with `no-grant` (Wisp: `0x48`), also when the dial itself failed. Before, such a connection stayed open until the next recheck (`recheckIntervalMs`, 30 seconds by default).

The same goes for a Wisp session whose opt-in (`egress:wisp:open`) goes while `verifyRequest` is awaited, and for `lookup`: if the DNS grant goes while the name is being looked up, the answer is `no-grant`. Before, the addresses were still sent.
