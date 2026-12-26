---
"@johnhenry/browsermesh-realm": patch
---

A peer that a realm host refuses now gets the reason. The host sent it and closed the link at once, so over WebRTC the dialler could see `peer-closed` instead of, for example, `subject-mismatch`. Now the dialler closes when it has the reason, as it did before too, and the host closes only if that has not happened within 2 s (new limit `refusalCloseMs`) or if the peer goes on sending.

Nothing changes on the wire, and diallers with older releases work as before.

On the host, the admission event `closed` for such a link now usually says `peer-closed`. The reason is in the event `refused`, as before.
